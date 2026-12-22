import {
    ApplicationManifestSchema,
    type ApplicationLifecycle,
    type ApplicationManifest,
    type CallerChannel,
    type CapabilityDescriptor,
    type ConfirmationMode,
    type DecisionRecord,
    type ExposureState,
    type NotificationLevel,
    type Signal,
    type SignalSource,
    type TaintLabel,
} from "@wyco/core";
import { AuditLog } from "./audit.js";
import {
    generateComponentEnvironment,
    mergeConstraintSchemas,
    type GeneratedComponentEnvironment,
} from "./codegen.js";
import { ExposureTracker } from "./difc.js";
import { projectValue } from "./projector.js";
import { SlidingWindowRateLimiter } from "./ratelimit.js";
import { CapabilityRegistry } from "./registry.js";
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

export interface WycoGateOptions {
    registry?: CapabilityRegistry;
    exposure?: ExposureTracker;
    validator?: SchemaValidator;
    rateLimiter?: SlidingWindowRateLimiter;
    audit?: AuditLog;
    store?: DiskAppStore;
    notifyRateLimitPerMinute?: number;
}

/**
 * Policy Enforcement Point (PEP) for wyco.
 * Governs planning, manifest freezing, input/output validation, FieldMask projection,
 * 2-bit DIFC escalation (agent + app), rate limiting, disk persistence, and audit logging.
 */
export class WycoGate {
    readonly registry: CapabilityRegistry;
    readonly exposure: ExposureTracker;
    readonly validator: SchemaValidator;
    readonly rateLimiter: SlidingWindowRateLimiter;
    readonly audit: AuditLog;
    readonly store?: DiskAppStore;

    private readonly apps = new Map<string, AppRecord>();
    private readonly viewJsonEntries: ViewJsonEntry[] = [];
    private readonly viewJsonListeners = new Set<(entry: ViewJsonEntry) => void>();
    private readonly notifyRateLimitPerMinute: number;
    private seqCounter = 0;

    constructor(opts: WycoGateOptions = {}) {
        this.registry = opts.registry ?? new CapabilityRegistry();
        this.exposure = opts.exposure ?? new ExposureTracker();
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

            const record: AppRecord = {
                id: item.id,
                lifecycle: item.lifecycle,
                plannedManifest: item.plannedManifest,
                frozenManifest: item.frozenManifest,
                environments,
                sources: item.sources,
                props: item.props,
                requiresReapproval: item.frozenManifest === null,
                escalationReasons: [],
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
     * - Frictionless for zero-capability / non-privileged views.
     * - Gated like a `mutating` action under 2-bit DIFC when the app holds privileged capabilities
     *   (preventing untrusted prompt injections from steering privileged capability inputs via props).
     */
    updateAppProps(params: {
        appId: string;
        props: Record<string, unknown>;
        sessionId?: string;
        confirmed?: ConfirmationMode;
    }):
        | { status: "ok"; props: Record<string, unknown> }
        | { status: "awaiting_approval"; required_confirmation: ConfirmationMode }
        | { status: "error"; code: string; message: string } {
        const record = this.apps.get(params.appId);
        if (!record) {
            return {
                status: "error",
                code: "APP_NOT_FOUND",
                message: `Application "${params.appId}" not found`,
            };
        }

        const viewComp = record.plannedManifest.components.view;
        if (!viewComp) {
            return {
                status: "error",
                code: "NO_VIEW",
                message: `Application "${params.appId}" has no view component`,
            };
        }

        if (viewComp.props_schema) {
            const check = this.validator.validate(viewComp.props_schema, params.props);
            if (!check.ok) {
                return {
                    status: "error",
                    code: "INVALID_PROPS",
                    message: check.errors.join("; "),
                };
            }
        }

        const privileged = this.isAppPrivileged(record.plannedManifest);
        if (privileged && params.sessionId) {
            const req = this.exposure.requiredConfirmationForAgent(
                params.sessionId,
                { labels: [], effect: "mutating" },
                "agent",
            );
            if (!this.satisfiesConfirmation(req, params.confirmed)) {
                return {
                    status: "awaiting_approval",
                    required_confirmation: req,
                };
            }
        }

        record.props = structuredClone(params.props);
        record.updatedAt = Date.now();
        this.persistApp(record);

        this.audit.record({
            actor: params.sessionId ? "agent" : "app",
            actor_id: params.sessionId ?? params.appId,
            purpose: record.plannedManifest.purpose,
            action: `update_props:${params.appId}`,
            outcome: "granted",
            details: { privileged },
        });

        return { status: "ok", props: structuredClone(record.props) };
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
            privileged: this.isAppPrivileged(record.plannedManifest),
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

    approveApp(appId: string): { app: AppRecord; decision: DecisionRecord } {
        const record = this.apps.get(appId);
        if (!record) {
            throw new Error(`Application "${appId}" not found`);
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
                details: { errors: validation.errors },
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
        message: string,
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
                details: { level, preview: message.slice(0, 120) },
            });
        }
        return { allowed: rl.allowed, retryAfterMs: rl.retryAfterMs };
    }

    async invokeAsApp(params: {
        appId: string;
        component: "view" | "watcher";
        capabilityId: string;
        input: unknown;
        confirmed?: ConfirmationMode;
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
        const requiredConfirm = this.exposure.requiredConfirmationForApp(
            manifest,
            reg.descriptor,
            grant,
            this.registry.descriptorsMap(),
        );
        if (!this.satisfiesConfirmation(requiredConfirm, params.confirmed)) {
            return {
                status: "awaiting_approval",
                required_confirmation: requiredConfirm,
            };
        }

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
        confirmed?: ConfirmationMode;
        signal?: AbortSignal;
        nowMs?: number;
    }): Promise<
        | { status: "ok"; stream: AsyncIterable<Signal<unknown>> }
        | { status: "awaiting_approval"; required_confirmation: ConfirmationMode }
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

        const requiredConfirm = this.exposure.requiredConfirmationForApp(
            manifest,
            reg.descriptor,
            grant,
            this.registry.descriptorsMap(),
        );
        if (!this.satisfiesConfirmation(requiredConfirm, params.confirmed)) {
            return {
                status: "awaiting_approval",
                required_confirmation: requiredConfirm,
            };
        }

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

    async invokeAsAgent(params: {
        sessionId: string;
        capabilityId: string;
        tier?: string;
        channel: CallerChannel;
        input: unknown;
        purpose: string;
        confirmed?: ConfirmationMode;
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
        const tierSpec = reg.descriptor.tiers[tierId];
        if (!tierSpec) {
            return {
                status: "error",
                code: "INVALID_TIER",
                message: `Capability "${params.capabilityId}" has no tier "${tierId}"`,
            };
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

        const requiredConfirm = this.exposure.requiredConfirmationForAgent(
            params.sessionId,
            reg.descriptor,
            params.channel,
        );
        if (!this.satisfiesConfirmation(requiredConfirm, params.confirmed)) {
            return {
                status: "awaiting_approval",
                required_confirmation: requiredConfirm,
            };
        }

        if (!reg.invoker) {
            return {
                status: "error",
                code: "NO_INVOKER",
                message: `Capability "${params.capabilityId}" has no runtime invoker attached`,
            };
        }

        const raw = await reg.invoker(params.input);
        const projected = projectValue(raw, tierSpec);
        const taintLabels = reg.descriptor.labels.filter(
            (l): l is TaintLabel => l === "sensitive" || l === "untrusted",
        );

        const signal: Signal<unknown> = {
            value: projected,
            sources: [
                {
                    capability_id: reg.descriptor.id,
                    disclosure_tier_id: tierId,
                    labels: taintLabels,
                },
            ],
            timestamp: Date.now(),
            seq: this.seqCounter++,
        };

        // Only `channel: "agent"` taints the agent session; `view_only` goes to Trusted Shell `/view/json`
        if (params.channel === "agent" && taintLabels.length > 0) {
            const previewStr = JSON.stringify(projected).slice(0, 200);
            this.exposure.recordAgentRead(params.sessionId, {
                capability_id: reg.descriptor.id,
                labels: reg.descriptor.labels,
                disclosure_tier_id: tierId,
                preview: previewStr,
            });
        } else if (params.channel === "view_only") {
            const entry: ViewJsonEntry = {
                id: `vj_${Date.now()}_${this.seqCounter}`,
                session_id: params.sessionId,
                capability_id: reg.descriptor.id,
                purpose: params.purpose,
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
            actor_id: params.sessionId,
            purpose: params.purpose,
            action: `invoke:${params.capabilityId}`,
            outcome: "granted",
            details: { tier: tierId, channel: params.channel },
        });

        return { status: "ok", signal, channel: params.channel };
    }

    declassifySource(sessionId: string, sourceId: string): ExposureState {
        const { state, source } = this.exposure.declassifySource(sessionId, sourceId);
        this.audit.record({
            actor: "agent",
            actor_id: sessionId,
            purpose: "user_declassification",
            action: `declassify:${source.capability_id}`,
            outcome: "declassified",
            details: { source_id: source.source_id, tier: source.disclosure_tier_id },
        });
        return state;
    }

    private satisfiesConfirmation(
        required: ConfirmationMode,
        provided?: ConfirmationMode,
    ): boolean {
        const rank: Record<ConfirmationMode, number> = {
            none: 0,
            per_invocation: 1,
            typed_confirm: 2,
        };
        return rank[provided ?? "none"] >= rank[required];
    }
}
