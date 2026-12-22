import crypto from "node:crypto";
import {
    ApplicationManifestSchema,
    type ApplicationLifecycle,
    type ApplicationManifest,
    type ApprovalDecision,
    type ApprovalStage,
    type ApprovalStatus,
    type CallerChannel,
    type CapabilityDescriptor,
    type ConfirmationMode,
    type DecisionRecord,
    type NotificationLevel,
    type Signal,
    type SignalSource,
    type TaintLabel,
} from "@wyco/core";
import { ApprovalBroker, ApprovalError } from "./approvals.js";
import { AuditLog } from "./audit.js";
import {
    generateComponentEnvironment,
    mergeConstraintSchemas,
    type GeneratedComponentEnvironment,
} from "./codegen.js";
import { agentCallPolicy, requiredConfirmationForApp } from "./difc.js";
import { projectValue } from "./projector.js";
import { SlidingWindowRateLimiter } from "./ratelimit.js";
import { CapabilityRegistry, type RegisteredCapability } from "./registry.js";
import type { DiskAppStore } from "./storage.js";
import { SchemaValidator } from "./validator.js";

export interface AppRecord {
    id: string;
    lifecycle: ApplicationLifecycle;
    plannedManifest: ApplicationManifest;
    frozenManifest: ApplicationManifest | null;
    environments: Partial<Record<"view" | "watcher", GeneratedComponentEnvironment>>;
    sources: { watcher?: string; view?: string };
    props: Record<string, unknown>;
    requiresReapproval: boolean;
    escalationReasons: string[];
    updatedAt: number;
}

export interface ViewJsonEntry {
    id: string;
    session_id: string;
    capability_id: string;
    purpose: string;
    signal: Signal<unknown>;
    at: number;
}

export interface PlanResult {
    manifest: ApplicationManifest;
    lifecycle: ApplicationLifecycle;
    environments: Partial<Record<"view" | "watcher", GeneratedComponentEnvironment>>;
    requires_reapproval: boolean;
    escalation_reasons: string[];
}

export interface GateInvokeResult {
    status: "ok" | "awaiting_approval" | "rate_limited" | "error";
    signal?: Signal<unknown>;
    signals?: Signal<unknown>[];
    required_confirmation?: ConfirmationMode;
    /** Identifies the pending user decision. Never proof that it was approved. */
    request_id?: string;
    retry_after_ms?: number;
    channel?: CallerChannel;
    code?: string;
    message?: string;
}

/**
 * Compares a newly proposed `wyco.json` against a previously approved frozen manifest
 * to detect any capability or scope escalation requiring re-approval.
 */
export function diffManifestEscalation(
    previous: ApplicationManifest,
    next: ApplicationManifest,
    registry: ReadonlyMap<string, CapabilityDescriptor>,
): string[] {
    const reasons: string[] = [];
    const prevCaps = new Map(previous.capabilities.map((c) => [c.id, c]));

    for (const nextCap of next.capabilities) {
        const prevCap = prevCaps.get(nextCap.id);
        const desc = registry.get(nextCap.id);

        if (!prevCap) {
            reasons.push(`Added new capability "${nextCap.id}"`);
            continue;
        }

        if (desc) {
            const prevIdx = desc.tier_order.indexOf(prevCap.tier);
            const nextIdx = desc.tier_order.indexOf(nextCap.tier);
            if (nextIdx > prevIdx) {
                reasons.push(
                    `Widened disclosure tier on "${nextCap.id}" from "${prevCap.tier}" to "${nextCap.tier}"`,
                );
            }
            if (
                (desc.effect === "mutating" || desc.effect === "destructive") &&
                JSON.stringify(prevCap) !== JSON.stringify(nextCap)
            ) {
                reasons.push(`Modified grant for ${desc.effect} capability "${nextCap.id}"`);
            }
        }

        if (
            nextCap.max_calls_per_minute !== prevCap.max_calls_per_minute &&
            (nextCap.max_calls_per_minute === undefined ||
                (prevCap.max_calls_per_minute !== undefined &&
                    nextCap.max_calls_per_minute > prevCap.max_calls_per_minute))
        ) {
            reasons.push(`Raised rate limit on "${nextCap.id}"`);
        }

        if (
            JSON.stringify(prevCap.input_constraints ?? null) !==
            JSON.stringify(nextCap.input_constraints ?? null)
        ) {
            reasons.push(`Changed input_constraints on "${nextCap.id}"`);
        }
    }

    for (const compName of ["view", "watcher"] as const) {
        const prevComp = previous.components[compName];
        const nextComp = next.components[compName];
        if (!prevComp && nextComp) {
            reasons.push(`Added "${compName}" component`);
            continue;
        }
        if (prevComp && nextComp) {
            const prevAllowed = new Set(prevComp.allowed_capabilities);
            for (const capId of nextComp.allowed_capabilities) {
                if (!prevAllowed.has(capId)) {
                    reasons.push(`Expanded ${compName}.allowed_capabilities with "${capId}"`);
                }
            }
        }
    }

    if (
        JSON.stringify(previous.components.watcher?.output_schema ?? null) !==
        JSON.stringify(next.components.watcher?.output_schema ?? null)
    ) {
        reasons.push("Changed watcher.output_schema");
    }

    return reasons;
}

export type PropsUpdateResult =
    | { status: "ok"; props: Record<string, unknown> }
    | { status: "awaiting_approval"; required_confirmation: ConfirmationMode; request_id: string }
    | { status: "error"; code: string; message: string };

export interface PropsAppliedEvent {
    app_id: string;
    props: Record<string, unknown>;
    open: boolean;
}

export interface ShellErrorEntry {
    capability_id: string;
    message: string;
    at: number;
}

/** Larger results must use a narrower tier; nobody can meaningfully preview them. */
const MAX_RELEASE_BYTES = 256 * 1024;

/** Raised instead of upstream errors, whose text may contain private values. */
const GENERIC_CALL_FAILURE = {
    status: "error",
    code: "CALL_FAILED",
    message: "The capability call failed. Details are available to the user in the Trusted Shell.",
} as const;

export interface WycoGateOptions {
    registry?: CapabilityRegistry;
    approvals?: ApprovalBroker;
    validator?: SchemaValidator;
    rateLimiter?: SlidingWindowRateLimiter;
    audit?: AuditLog;
    store?: DiskAppStore;
    notifyRateLimitPerMinute?: number;
}

/**
 * Policy Enforcement Point (PEP) for wyco.
 * Governs planning, manifest freezing, input/output validation, FieldMask projection,
 * the direct agent call policy, application DIFC, rate limiting, disk persistence, and audit logging.
 */
export class WycoGate {
    readonly registry: CapabilityRegistry;
    readonly approvals: ApprovalBroker;
    readonly validator: SchemaValidator;
    readonly rateLimiter: SlidingWindowRateLimiter;
    readonly audit: AuditLog;
    readonly store?: DiskAppStore;

    private readonly apps = new Map<string, AppRecord>();
    private readonly viewJsonEntries: ViewJsonEntry[] = [];
    private readonly viewJsonListeners = new Set<(entry: ViewJsonEntry) => void>();
    private readonly propsListeners = new Set<(ev: PropsAppliedEvent) => void>();
    private readonly shellErrors: ShellErrorEntry[] = [];
    private readonly notifyRateLimitPerMinute: number;
    private seqCounter = 0;

    constructor(opts: WycoGateOptions = {}) {
        this.registry = opts.registry ?? new CapabilityRegistry();
        this.approvals = opts.approvals ?? new ApprovalBroker();
        this.validator = opts.validator ?? new SchemaValidator();
        this.rateLimiter = opts.rateLimiter ?? new SlidingWindowRateLimiter();
        this.audit = opts.audit ?? new AuditLog();
        this.store = opts.store;
        this.notifyRateLimitPerMinute = opts.notifyRateLimitPerMinute ?? 30;
    }

    /** Reloads previously persisted apps from DiskAppStore into memory. */
    hydrateFromStore(): AppRecord[] {
        if (!this.store) return [];
        const persisted = this.store.loadAllApps();
        const descriptors = this.effectiveDescriptors();
        const restored: AppRecord[] = [];

        for (const item of persisted) {
            const environments: Partial<Record<"view" | "watcher", GeneratedComponentEnvironment>> = {};
            try {
                if (item.plannedManifest.components.view) {
                    environments.view = generateComponentEnvironment(
                        item.plannedManifest,
                        "view",
                        descriptors,
                    );
                }
                if (item.plannedManifest.components.watcher) {
                    environments.watcher = generateComponentEnvironment(
                        item.plannedManifest,
                        "watcher",
                        descriptors,
                    );
                }
            } catch {
                // Keep app recallable even if a referenced MCP server is currently offline
            }

            // Re-derive pending escalations so a restart cannot hide one from the user
            const escalationReasons = item.frozenManifest
                ? diffManifestEscalation(item.frozenManifest, item.plannedManifest, descriptors)
                : [];

            const record: AppRecord = {
                id: item.id,
                lifecycle: item.lifecycle,
                plannedManifest: item.plannedManifest,
                frozenManifest: item.frozenManifest,
                environments,
                sources: item.sources,
                props: item.props,
                requiresReapproval: item.frozenManifest === null || escalationReasons.length > 0,
                escalationReasons,
                updatedAt: item.updated_at,
            };
            this.apps.set(record.id, record);
            restored.push(record);
        }

        return restored;
    }

    /** Returns true if an app declares any sensitive, mutating, or destructive capability. */
    isAppPrivileged(manifest: ApplicationManifest): boolean {
        const descriptors = this.registry.descriptorsMap();
        return manifest.capabilities.some((g) => {
            const desc = descriptors.get(g.id);
            if (!desc) return true; // fail-closed if capability metadata is missing
            return (
                desc.labels.includes("sensitive") ||
                desc.labels.includes("external") ||
                desc.effect === "mutating" ||
                desc.effect === "destructive"
            );
        });
    }

    /** What the user will be asked before each call, by capability id. */
    confirmationsFor(manifest: ApplicationManifest): Record<string, ConfirmationMode> {
        const descriptors = this.registry.descriptorsMap();
        return Object.fromEntries(
            manifest.capabilities.flatMap((g) => {
                const desc = descriptors.get(g.id);
                return desc
                    ? [[g.id, requiredConfirmationForApp(manifest, desc, g, descriptors)]]
                    : [];
            }),
        );
    }

    /**
     * An app is privileged if either its running or its proposed manifest is, so proposing a
     * capability-free manifest cannot unlock props on the approved app that is still running.
     */
    private isRecordPrivileged(record: AppRecord): boolean {
        return (
            this.isAppPrivileged(record.plannedManifest) ||
            (record.frozenManifest !== null && this.isAppPrivileged(record.frozenManifest))
        );
    }

    /** Digest of exactly what the shell displays for approval. */
    approvalDigest(record: AppRecord): string {
        return crypto
            .createHash("sha256")
            .update(JSON.stringify([record.plannedManifest, record.props]))
            .digest("hex");
    }

    onPropsApplied(listener: (ev: PropsAppliedEvent) => void): () => void {
        this.propsListeners.add(listener);
        return () => {
            this.propsListeners.delete(listener);
        };
    }

    /** Upstream failures from agent calls. Trusted Shell only. */
    listShellErrors(): ShellErrorEntry[] {
        return this.shellErrors.map((e) => ({ ...e }));
    }

    /** Saves compiled source files onto the app record and disk store. */
    recordAppSource(appId: string, sources: { watcher?: string; view?: string }): AppRecord {
        const record = this.apps.get(appId);
        if (!record) {
            throw new Error(`Application "${appId}" not found`);
        }
        if (sources.watcher !== undefined) record.sources.watcher = sources.watcher;
        if (sources.view !== undefined) record.sources.view = sources.view;
        record.updatedAt = Date.now();
        this.persistApp(record);
        return record;
    }

    /**
     * Validates and updates agent-authored `props` for a view component.
     * - Frictionless for apps with no privileged capability.
     * - Otherwise an agent's update waits for the user, who sees the new values first.
     */
    updateAppProps(params: {
        appId: string;
        props: Record<string, unknown>;
        actor: "agent" | "shell";
        actorId?: string;
        /** Open the app in the shell once the update is applied. */
        open?: boolean;
    }): PropsUpdateResult {
        const check = this.checkProps(params.appId, params.props);
        if (!check.ok) return check.error;

        if (params.actor === "agent" && this.isRecordPrivileged(check.record)) {
            const request_id = this.approvals.create({
                kind: "props",
                status: "awaiting_confirmation",
                required: "per_invocation",
                target: params.appId,
                actorId: params.actorId ?? "agent",
                purpose: check.record.plannedManifest.purpose,
                input: { props: params.props, open: params.open ?? false },
            });
            return { status: "awaiting_approval", required_confirmation: "per_invocation", request_id };
        }

        return this.applyProps(
            check.record,
            params.props,
            params.open ?? false,
            params.actorId ?? params.actor,
        );
    }

    private checkProps(
        appId: string,
        props: Record<string, unknown>,
    ):
        | { ok: true; record: AppRecord }
        | { ok: false; error: { status: "error"; code: string; message: string } } {
        const fail = (code: string, message: string) => ({
            ok: false as const,
            error: { status: "error" as const, code, message },
        });
        const record = this.apps.get(appId);
        if (!record) return fail("APP_NOT_FOUND", `Application "${appId}" not found`);

        const view = record.plannedManifest.components.view;
        if (!view) return fail("NO_VIEW", `Application "${appId}" has no view component`);

        if (view.props_schema) {
            const res = this.validator.validate(view.props_schema, props);
            if (!res.ok) return fail("INVALID_PROPS", res.errors.join("; "));
        }
        return { ok: true, record };
    }

    private applyProps(
        record: AppRecord,
        props: Record<string, unknown>,
        open: boolean,
        actorId: string,
    ): PropsUpdateResult {
        record.props = structuredClone(props);
        record.updatedAt = Date.now();
        this.persistApp(record);
        this.audit.record({
            actor: "agent",
            actor_id: actorId,
            purpose: record.plannedManifest.purpose,
            action: `update_props:${record.id}`,
            outcome: "granted",
            details: { privileged: this.isRecordPrivileged(record) },
        });
        for (const cb of this.propsListeners) {
            cb({ app_id: record.id, props: structuredClone(props), open });
        }
        return { status: "ok", props: structuredClone(record.props) };
    }

    /** Short listing for agents: enough to pick an app, without manifests or runtime state. */
    listAppsForAgent() {
        return [...this.apps.values()].map((record) => {
            const { name, version, purpose, capabilities, components } = record.plannedManifest;
            const propsSchema = components.view?.props_schema;
            return {
                id: record.id,
                name,
                version,
                purpose,
                lifecycle: record.lifecycle,
                capabilities: capabilities.map(({ id, tier }) => ({ id, tier })),
                components: Object.keys(components),
                ...(propsSchema ? { props_schema: structuredClone(propsSchema) } : {}),
                // The listed access is only proposed until the user approves it
                ...(record.requiresReapproval ? { awaiting_approval: true } : {}),
            };
        });
    }

    /**
     * Cross-agent recall payload: returns static manifest, source files, generated `.d.ts`,
     * and agent-authored `props` ONLY — never private runtime emissions or gated stderr logs.
     */
    getAppForRecall(appId: string) {
        const record = this.apps.get(appId);
        if (!record) return undefined;
        return {
            id: record.id,
            lifecycle: record.lifecycle,
            frozen: record.frozenManifest !== null,
            privileged: this.isRecordPrivileged(record),
            manifest: structuredClone(record.plannedManifest),
            sources: structuredClone(record.sources),
            props: structuredClone(record.props),
            environments: structuredClone(record.environments),
            updated_at: record.updatedAt,
        };
    }

    private persistApp(record: AppRecord): void {
        if (!this.store) return;
        this.store.saveApp({
            id: record.id,
            lifecycle: record.lifecycle,
            plannedManifest: record.plannedManifest,
            frozenManifest: record.frozenManifest,
            props: record.props,
            sources: record.sources,
            updated_at: record.updatedAt,
        });
    }

    private effectiveDescriptors(): Map<string, CapabilityDescriptor> {
        const descriptors = this.registry.descriptorsMap();
        const effective = new Map<string, CapabilityDescriptor>();
        for (const [id, desc] of descriptors.entries()) {
            const reg = this.registry.get(id);
            if (reg?.inputConstraints) {
                effective.set(id, {
                    ...desc,
                    input_schema: mergeConstraintSchemas(desc.input_schema, reg.inputConstraints),
                });
            } else {
                effective.set(id, desc);
            }
        }
        return effective;
    }

    getApp(appId: string): AppRecord | undefined {
        return this.apps.get(appId);
    }

    listApps(): AppRecord[] {
        return [...this.apps.values()];
    }

    listViewJson(): ViewJsonEntry[] {
        return this.viewJsonEntries.map((e) => structuredClone(e));
    }

    onViewJson(listener: (entry: ViewJsonEntry) => void): () => void {
        this.viewJsonListeners.add(listener);
        return () => {
            this.viewJsonListeners.delete(listener);
        };
    }

    planApp(rawManifest: unknown): PlanResult {
        const manifest = ApplicationManifestSchema.parse(rawManifest);
        const descriptors = this.registry.descriptorsMap();

        // Validate every referenced capability and tier exists in the registry
        for (const grant of manifest.capabilities) {
            const desc = descriptors.get(grant.id);
            if (!desc) {
                throw new Error(`Capability "${grant.id}" is not registered in the daemon`);
            }
            if (!(grant.tier in desc.tiers)) {
                throw new Error(
                    `Capability "${grant.id}" does not define disclosure tier "${grant.tier}"`,
                );
            }
        }

        const effectiveDescriptors = this.effectiveDescriptors();

        const environments: Partial<Record<"view" | "watcher", GeneratedComponentEnvironment>> = {};
        if (manifest.components.view) {
            environments.view = generateComponentEnvironment(
                manifest,
                "view",
                effectiveDescriptors,
            );
        }
        if (manifest.components.watcher) {
            environments.watcher = generateComponentEnvironment(
                manifest,
                "watcher",
                effectiveDescriptors,
            );
        }

        const existing = this.apps.get(manifest.id);
        const escalationReasons = existing?.frozenManifest
            ? diffManifestEscalation(existing.frozenManifest, manifest, descriptors)
            : [];
        const requiresReapproval = !existing?.frozenManifest || escalationReasons.length > 0;

        const record: AppRecord = {
            id: manifest.id,
            lifecycle: "planned",
            plannedManifest: manifest,
            frozenManifest: existing?.frozenManifest ?? null,
            environments,
            sources: existing?.sources ?? {},
            props: existing?.props ?? {},
            requiresReapproval,
            escalationReasons,
            updatedAt: Date.now(),
        };
        this.apps.set(manifest.id, record);
        this.persistApp(record);

        return {
            manifest,
            lifecycle: record.lifecycle,
            environments,
            requires_reapproval: requiresReapproval,
            escalation_reasons: escalationReasons,
        };
    }

    /**
     * Freezes the planned manifest. Pass the digest the user was shown so a plan swapped in
     * between display and click is rejected.
     */
    approveApp(appId: string, expectedDigest?: string): { app: AppRecord; decision: DecisionRecord } {
        const record = this.apps.get(appId);
        if (!record) {
            throw new Error(`Application "${appId}" not found`);
        }
        if (expectedDigest !== undefined && expectedDigest !== this.approvalDigest(record)) {
            throw new ApprovalError("CONFLICT", "The application changed since it was displayed");
        }

        record.frozenManifest = structuredClone(record.plannedManifest);
        record.lifecycle = "approved";
        record.requiresReapproval = false;
        record.escalationReasons = [];
        record.updatedAt = Date.now();
        this.persistApp(record);

        const decision = this.audit.record({
            actor: "app",
            actor_id: appId,
            purpose: record.frozenManifest.purpose,
            action: "approve_manifest",
            outcome: "granted",
            details: {
                version: record.frozenManifest.version,
                capabilities: record.frozenManifest.capabilities.map((c) => `${c.id}@${c.tier}`),
            },
        });

        return { app: record, decision };
    }

    /**
     * Validates a watcher's `emit` payload against its declared `output_schema` and wraps it
     * in an authoritative `Signal<O>` stamped with the watcher's upper-bound capability sources.
     */
    validateWatcherEmission(
        appId: string,
        value: unknown,
    ): { ok: true; signal: Signal<unknown> } | { ok: false; code: string; errors: string[] } {
        const app = this.apps.get(appId);
        if (!app?.frozenManifest) {
            return {
                ok: false,
                code: "APP_NOT_APPROVED",
                errors: [`Application "${appId}" is not approved`],
            };
        }
        const watcher = app.frozenManifest.components.watcher;
        if (!watcher) {
            return {
                ok: false,
                code: "NO_WATCHER",
                errors: [`Application "${appId}" has no watcher component`],
            };
        }

        const validation = this.validator.validateWatcherOutput(watcher.output_schema, value);
        if (!validation.ok) {
            this.audit.record({
                actor: "app",
                actor_id: appId,
                purpose: app.frozenManifest.purpose,
                action: "watcher_emit",
                outcome: "denied",
                details: { reason: "invalid_output", error_count: validation.errors.length },
            });
            return {
                ok: false,
                code: "INVALID_OUTPUT",
                errors: validation.errors,
            };
        }

        const grantsById = new Map(app.frozenManifest.capabilities.map((g) => [g.id, g]));
        const sources: SignalSource[] = [];
        for (const capId of watcher.allowed_capabilities) {
            const cap = this.registry.get(capId)?.descriptor;
            const grant = grantsById.get(capId);
            if (!cap || !grant) continue;
            sources.push({
                capability_id: cap.id,
                disclosure_tier_id: grant.tier,
                labels: cap.labels.filter(
                    (l): l is TaintLabel => l === "sensitive" || l === "untrusted",
                ),
            });
        }
        if (sources.length === 0) {
            sources.push({
                capability_id: `app.${appId}.watcher`,
                disclosure_tier_id: "full",
                labels: [],
            });
        }

        return {
            ok: true,
            signal: {
                value: structuredClone(value),
                sources,
                timestamp: Date.now(),
                seq: this.seqCounter++,
            },
        };
    }

    /** Rate-limited local notification gate for `@wyco/core` `notify()`. */
    checkNotify(
        appId: string,
        level: NotificationLevel,
        nowMs = Date.now(),
    ): { allowed: boolean; retryAfterMs: number } {
        const rl = this.rateLimiter.checkAndConsume(
            `notify:${appId}`,
            this.notifyRateLimitPerMinute,
            nowMs,
        );
        if (!rl.allowed) {
            this.audit.record({
                actor: "app",
                actor_id: appId,
                purpose: "local_notification",
                action: "notify",
                outcome: "denied",
                details: { level, reason: "rate_limited" },
            });
        } else {
            this.audit.record({
                actor: "app",
                actor_id: appId,
                purpose: "local_notification",
                action: "notify",
                outcome: "granted",
                details: { level },
            });
        }
        return { allowed: rl.allowed, retryAfterMs: rl.retryAfterMs };
    }

    async invokeAsApp(params: {
        appId: string;
        component: "view" | "watcher";
        capabilityId: string;
        input: unknown;
        /** Id of a confirmation the user already approved for this exact call. */
        confirmationId?: string;
        nowMs?: number;
    }): Promise<GateInvokeResult> {
        const app = this.apps.get(params.appId);
        if (!app?.frozenManifest) {
            return {
                status: "error",
                code: "APP_NOT_APPROVED",
                message: `Application "${params.appId}" is not approved`,
            };
        }

        const manifest = app.frozenManifest;
        const comp = manifest.components[params.component];
        if (!comp) {
            return {
                status: "error",
                code: "COMPONENT_NOT_FOUND",
                message: `Component "${params.component}" not declared in "${params.appId}"`,
            };
        }

        if (!comp.allowed_capabilities.includes(params.capabilityId)) {
            this.audit.record({
                actor: "app",
                actor_id: params.appId,
                purpose: manifest.purpose,
                action: `invoke:${params.capabilityId}`,
                outcome: "denied",
                details: { component: params.component, reason: "outside_component_scope" },
            });
            return {
                status: "error",
                code: "FORBIDDEN_CAPABILITY",
                message: `Component "${params.component}" is not allowed to invoke "${params.capabilityId}"`,
            };
        }

        const grant = manifest.capabilities.find((g) => g.id === params.capabilityId);
        const reg = this.registry.get(params.capabilityId);
        if (!grant || !reg) {
            return {
                status: "error",
                code: "CAPABILITY_NOT_FOUND",
                message: `Capability "${params.capabilityId}" is not registered`,
            };
        }

        // Validate input against base input_schema, server overlay input_constraints, and manifest input_constraints
        const combinedConstraints =
            reg.inputConstraints && grant.input_constraints
                ? mergeConstraintSchemas(reg.inputConstraints, grant.input_constraints)
                : (grant.input_constraints ?? reg.inputConstraints);

        const inputCheck = this.validator.validateInput(
            reg.descriptor.input_schema,
            params.input,
            combinedConstraints,
        );
        if (!inputCheck.ok) {
            return {
                status: "error",
                code: "INVALID_INPUT",
                message: inputCheck.errors.join("; "),
            };
        }

        // Enforce app-level DIFC & manifest confirmation rules before consuming rate-limit quota
        const requiredConfirm = requiredConfirmationForApp(
            manifest,
            reg.descriptor,
            grant,
            this.registry.descriptorsMap(),
        );
        const pending = this.requireAppConfirmation(params, manifest, reg, grant.tier, requiredConfirm);
        if (pending) return pending;

        // Enforce rate limit
        if (grant.max_calls_per_minute !== undefined) {
            const rl = this.rateLimiter.checkAndConsume(
                `app:${params.appId}:${params.capabilityId}`,
                grant.max_calls_per_minute,
                params.nowMs,
            );
            if (!rl.allowed) {
                this.audit.record({
                    actor: "app",
                    actor_id: params.appId,
                    purpose: manifest.purpose,
                    action: `invoke:${params.capabilityId}`,
                    outcome: "denied",
                    details: { reason: "rate_limited", retry_after_ms: rl.retryAfterMs },
                });
                return {
                    status: "rate_limited",
                    retry_after_ms: rl.retryAfterMs,
                    code: "RATE_LIMITED",
                    message: `Rate limit exceeded for "${params.capabilityId}"`,
                };
            }
        }

        if (!reg.invoker) {
            return {
                status: "error",
                code: "NO_INVOKER",
                message: `Capability "${params.capabilityId}" has no runtime invoker attached`,
            };
        }

        const tierSpec = reg.descriptor.tiers[grant.tier];
        const taintLabels = reg.descriptor.labels.filter(
            (l): l is TaintLabel => l === "sensitive" || l === "untrusted",
        );

        const raw = await reg.invoker(params.input);
        const projected = projectValue(raw, tierSpec);
        const signal: Signal<unknown> = {
            value: projected,
            sources: [
                {
                    capability_id: reg.descriptor.id,
                    disclosure_tier_id: grant.tier,
                    labels: taintLabels,
                },
            ],
            timestamp: Date.now(),
            seq: this.seqCounter++,
        };

        this.audit.record({
            actor: "app",
            actor_id: params.appId,
            purpose: manifest.purpose,
            action: `invoke:${params.capabilityId}`,
            outcome: "granted",
            details: { component: params.component, tier: grant.tier },
        });

        return { status: "ok", signal };
    }

    /**
     * Streams emissions from a `shape: "stream"` (or `request`) capability through the
     * full app gate (manifest, component scope, input_constraints, rate limit, app DIFC),
     * projecting every emission through FieldMask/reducers and wrapping in authoritative Signal<T>.
     */
    async streamAsApp(params: {
        appId: string;
        component: "view" | "watcher";
        capabilityId: string;
        input: unknown;
        /** Id of a confirmation the user already approved for this exact call. */
        confirmationId?: string;
        signal?: AbortSignal;
        nowMs?: number;
    }): Promise<
        | { status: "ok"; stream: AsyncIterable<Signal<unknown>> }
        | {
              status: "awaiting_approval";
              required_confirmation: ConfirmationMode;
              request_id?: string;
          }
        | { status: "rate_limited"; retry_after_ms: number; code: string; message: string }
        | { status: "error"; code: string; message: string }
    > {
        const app = this.apps.get(params.appId);
        if (!app?.frozenManifest) {
            return {
                status: "error",
                code: "APP_NOT_APPROVED",
                message: `Application "${params.appId}" is not approved`,
            };
        }

        const manifest = app.frozenManifest;
        const comp = manifest.components[params.component];
        if (!comp) {
            return {
                status: "error",
                code: "COMPONENT_NOT_FOUND",
                message: `Component "${params.component}" not declared in "${params.appId}"`,
            };
        }

        if (!comp.allowed_capabilities.includes(params.capabilityId)) {
            return {
                status: "error",
                code: "FORBIDDEN_CAPABILITY",
                message: `Component "${params.component}" is not allowed to invoke "${params.capabilityId}"`,
            };
        }

        const grant = manifest.capabilities.find((g) => g.id === params.capabilityId);
        const reg = this.registry.get(params.capabilityId);
        if (!grant || !reg || !reg.invoker) {
            return {
                status: "error",
                code: "CAPABILITY_NOT_FOUND",
                message: `Capability "${params.capabilityId}" is not available`,
            };
        }

        const combinedConstraints =
            reg.inputConstraints && grant.input_constraints
                ? mergeConstraintSchemas(reg.inputConstraints, grant.input_constraints)
                : (grant.input_constraints ?? reg.inputConstraints);

        const inputCheck = this.validator.validateInput(
            reg.descriptor.input_schema,
            params.input,
            combinedConstraints,
        );
        if (!inputCheck.ok) {
            return {
                status: "error",
                code: "INVALID_INPUT",
                message: inputCheck.errors.join("; "),
            };
        }

        const requiredConfirm = requiredConfirmationForApp(
            manifest,
            reg.descriptor,
            grant,
            this.registry.descriptorsMap(),
        );
        const pending = this.requireAppConfirmation(params, manifest, reg, grant.tier, requiredConfirm);
        if (pending) return pending;

        if (grant.max_calls_per_minute !== undefined) {
            const rl = this.rateLimiter.checkAndConsume(
                `app:${params.appId}:${params.capabilityId}`,
                grant.max_calls_per_minute,
                params.nowMs,
            );
            if (!rl.allowed) {
                return {
                    status: "rate_limited",
                    retry_after_ms: rl.retryAfterMs,
                    code: "RATE_LIMITED",
                    message: `Rate limit exceeded for "${params.capabilityId}"`,
                };
            }
        }

        const tierSpec = reg.descriptor.tiers[grant.tier];
        const taintLabels = reg.descriptor.labels.filter(
            (l): l is TaintLabel => l === "sensitive" || l === "untrusted",
        );

        this.audit.record({
            actor: "app",
            actor_id: params.appId,
            purpose: manifest.purpose,
            action: `stream:${params.capabilityId}`,
            outcome: "granted",
            details: { component: params.component, tier: grant.tier },
        });

        const rawOrIterable = await reg.invoker(params.input, params.signal);
        const nextSeq = () => this.seqCounter++;

        const stream: AsyncIterable<Signal<unknown>> = {
            async *[Symbol.asyncIterator]() {
                if (
                    rawOrIterable !== null &&
                    typeof rawOrIterable === "object" &&
                    Symbol.asyncIterator in rawOrIterable
                ) {
                    for await (const raw of rawOrIterable as AsyncIterable<unknown>) {
                        yield {
                            value: projectValue(raw, tierSpec),
                            sources: [
                                {
                                    capability_id: reg.descriptor.id,
                                    disclosure_tier_id: grant.tier,
                                    labels: taintLabels,
                                },
                            ],
                            timestamp: Date.now(),
                            seq: nextSeq(),
                        };
                    }
                } else {
                    yield {
                        value: projectValue(rawOrIterable, tierSpec),
                        sources: [
                            {
                                capability_id: reg.descriptor.id,
                                disclosure_tier_id: grant.tier,
                                labels: taintLabels,
                            },
                        ],
                        timestamp: Date.now(),
                        seq: nextSeq(),
                    };
                }
            },
        };

        return { status: "ok", stream };
    }

    /**
     * Returns a pending result unless the user already confirmed this exact call. Workers have
     * no way to wait for a person, so only view calls create a decision for the shell.
     */
    private requireAppConfirmation(
        params: {
            appId: string;
            component: "view" | "watcher";
            capabilityId: string;
            input: unknown;
            confirmationId?: string;
        },
        manifest: ApplicationManifest,
        reg: RegisteredCapability,
        tierId: string,
        required: ConfirmationMode,
    ): {
        status: "awaiting_approval";
        required_confirmation: ConfirmationMode;
        request_id?: string;
    } | null {
        if (required === "none") return null;
        const binding = JSON.stringify([
            params.appId,
            params.component,
            params.capabilityId,
            tierId,
            required,
            params.input ?? null,
        ]);
        if (this.approvals.consumeAppConfirmation(params.confirmationId, binding)) return null;

        const result = { status: "awaiting_approval" as const, required_confirmation: required };
        if (params.component !== "view") return result;
        return {
            ...result,
            request_id: this.approvals.create({
                kind: "app_call",
                status: "awaiting_confirmation",
                required,
                target: params.capabilityId,
                tierId,
                labels: reg.descriptor.labels,
                actorId: params.appId,
                purpose: manifest.purpose,
                input: params.input,
                binding,
            }),
        };
    }

    /**
     * Direct agent call. The decision depends only on the capability, tier, channel and the
     * user's settings (design §4). Calls needing a decision return a `request_id` to collect.
     */
    async invokeAsAgent(params: {
        capabilityId: string;
        tier?: string;
        channel: CallerChannel;
        input: unknown;
        purpose: string;
        /** Self-reported label for the audit log. Never affects the decision. */
        actorId?: string;
    }): Promise<GateInvokeResult> {
        const reg = this.registry.get(params.capabilityId);
        if (!reg) {
            return {
                status: "error",
                code: "CAPABILITY_NOT_FOUND",
                message: `Capability "${params.capabilityId}" is not registered`,
            };
        }

        const tierId = params.tier ?? reg.descriptor.tier_order[0] ?? "full";
        if (!Object.hasOwn(reg.descriptor.tiers, tierId)) {
            return {
                status: "error",
                code: "INVALID_TIER",
                message: `Capability "${params.capabilityId}" has no tier "${tierId}"`,
            };
        }

        const actorId = params.actorId ?? "agent";
        const policy = agentCallPolicy(reg.descriptor, tierId, params.channel, reg.agentAccess);
        if (!policy.allowed) {
            this.audit.record({
                actor: "agent",
                actor_id: actorId,
                purpose: params.purpose,
                action: `invoke:${params.capabilityId}`,
                outcome: "denied",
                details: { tier: tierId, channel: params.channel, reason: policy.code },
            });
            return { status: "error", code: policy.code, message: policy.message };
        }

        const inputCheck = this.validator.validateInput(
            reg.descriptor.input_schema,
            params.input,
            reg.inputConstraints,
        );
        if (!inputCheck.ok) {
            return {
                status: "error",
                code: "INVALID_INPUT",
                message: inputCheck.errors.join("; "),
            };
        }

        const request = {
            kind: "agent_call" as const,
            target: params.capabilityId,
            tierId,
            channel: params.channel,
            labels: reg.descriptor.labels,
            actorId,
            purpose: params.purpose,
            input: params.input,
        };
        const call = { ...params, tierId, actorId };

        if (policy.confirm !== "none") {
            return {
                status: "awaiting_approval",
                required_confirmation: policy.confirm,
                request_id: this.approvals.create({
                    ...request,
                    status: "awaiting_confirmation",
                    required: policy.confirm,
                }),
                channel: params.channel,
            };
        }

        if (policy.release) this.approvals.assertCapacity();
        const result = await this.runAgentCall(reg, call, policy.release);
        if (!result.ok) return { ...GENERIC_CALL_FAILURE };

        if (policy.release) {
            return {
                status: "awaiting_approval",
                required_confirmation: "per_invocation",
                request_id: this.approvals.create({
                    ...request,
                    status: "awaiting_release",
                    required: "none",
                    payload: result.signal,
                }),
                channel: params.channel,
            };
        }
        return {
            status: "ok",
            channel: params.channel,
            // `view_only` results go to the shell; the caller never receives them
            ...(params.channel === "agent" ? { signal: result.signal } : {}),
        };
    }

    /** Runs an agent call that policy or the user has cleared to run. */
    private async runAgentCall(
        reg: RegisteredCapability,
        call: {
            capabilityId: string;
            tierId: string;
            channel: CallerChannel;
            input: unknown;
            purpose: string;
            actorId: string;
        },
        held: boolean,
    ): Promise<{ ok: true; signal: Signal<unknown> } | { ok: false; error: string }> {
        const fail = (error: string) => {
            this.shellErrors.push({ capability_id: call.capabilityId, message: error, at: Date.now() });
            if (this.shellErrors.length > 50) this.shellErrors.shift();
            return { ok: false as const, error };
        };

        let signal: Signal<unknown>;
        try {
            if (!reg.invoker) throw new Error("Capability has no runtime invoker attached");
            const raw = await firstEmission(reg.invoker, call.input);
            signal = {
                value: projectValue(raw, reg.descriptor.tiers[call.tierId]),
                sources: [
                    {
                        capability_id: reg.descriptor.id,
                        disclosure_tier_id: call.tierId,
                        labels: reg.descriptor.labels.filter(
                            (l): l is TaintLabel => l === "sensitive" || l === "untrusted",
                        ),
                    },
                ],
                timestamp: Date.now(),
                seq: this.seqCounter++,
            };
        } catch (err) {
            return fail(err instanceof Error ? err.message : String(err));
        }
        if (held && Buffer.byteLength(JSON.stringify(signal)) > MAX_RELEASE_BYTES) {
            return fail(
                `Result is larger than ${MAX_RELEASE_BYTES / 1024} KB and cannot be previewed; use a narrower tier`,
            );
        }

        if (call.channel === "view_only") {
            const entry: ViewJsonEntry = {
                id: `vj_${Date.now()}_${this.seqCounter}`,
                session_id: call.actorId,
                capability_id: reg.descriptor.id,
                purpose: call.purpose,
                signal,
                at: Date.now(),
            };
            this.viewJsonEntries.push(entry);
            if (this.viewJsonEntries.length > 100) this.viewJsonEntries.shift();
            for (const cb of this.viewJsonListeners) {
                cb(structuredClone(entry));
            }
        }

        this.audit.record({
            actor: "agent",
            actor_id: call.actorId,
            purpose: call.purpose,
            action: `invoke:${call.capabilityId}`,
            outcome: "granted",
            details: { tier: call.tierId, channel: call.channel, ...(held ? { held: true } : {}) },
        });
        return { ok: true, signal };
    }

    /**
     * Applies a decision made in the Trusted Shell. The daemon runs the stored input itself,
     * so nothing the caller sends later can change what was approved.
     */
    async decideRequest(
        id: string,
        stage: ApprovalStage,
        decision: ApprovalDecision,
        typed?: string,
    ): Promise<{ status: ApprovalStatus }> {
        const req = this.approvals.decide(id, stage, decision, typed);
        this.audit.record({
            actor: req.kind === "app_call" ? "app" : "agent",
            actor_id: req.actorId,
            purpose: req.purpose,
            action: `${stage === "release" ? "release" : "confirm"}:${req.target}`,
            outcome: decision === "approve" ? "granted" : "denied",
            details: { kind: req.kind, ...(req.tierId ? { tier: req.tierId } : {}) },
        });
        if (decision === "decline" || stage === "release" || req.kind === "app_call") {
            return { status: req.status };
        }

        if (req.kind === "props") {
            const { props, open } = req.input as { props: Record<string, unknown>; open: boolean };
            // The app may have been replanned while the request waited
            const check = this.checkProps(req.target, props);
            if (!check.ok) {
                this.approvals.fail(id, check.error.message);
                return { status: "failed" };
            }
            this.applyProps(check.record, props, open, req.actorId);
            this.approvals.complete(id, "released");
            return { status: "released" };
        }

        const reg = this.registry.get(req.target);
        const tierId = req.tierId ?? "full";
        const channel = req.channel ?? "agent";
        const policy = reg && agentCallPolicy(reg.descriptor, tierId, channel, reg.agentAccess);
        if (!reg || !policy?.allowed) {
            this.approvals.fail(id, "Capability is no longer available to agents");
            return { status: "failed" };
        }

        const result = await this.runAgentCall(
            reg,
            {
                capabilityId: req.target,
                tierId,
                channel,
                input: req.input,
                purpose: req.purpose,
                actorId: req.actorId,
            },
            policy.release,
        );
        if (!result.ok) {
            this.approvals.fail(id, result.error);
            return { status: "failed" };
        }
        const status = policy.release ? "awaiting_release" : "released";
        this.approvals.complete(id, status, channel === "agent" ? result.signal : undefined);
        return { status };
    }
}

/** A direct agent call returns one fixed value, so a stream is reduced to its first emission. */
async function firstEmission(
    invoker: NonNullable<RegisteredCapability["invoker"]>,
    input: unknown,
): Promise<unknown> {
    const abort = new AbortController();
    const raw = await invoker(input, abort.signal);
    if (raw === null || typeof raw !== "object" || !(Symbol.asyncIterator in raw)) return raw;
    try {
        for await (const value of raw as AsyncIterable<unknown>) return value;
        throw new Error("Stream ended without a value");
    } finally {
        abort.abort();
    }
}
