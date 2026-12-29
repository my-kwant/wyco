import crypto from "node:crypto";
import fs from "node:fs";
import { isDeepStrictEqual } from "node:util";
import {
    ApplicationManifestSchema,
    COMPONENT_NAMES,
    isAction,
    type ApplicationLifecycle,
    type ApplicationManifest,
    type ApprovalDecision,
    type ApprovalStage,
    type ApprovalStatus,
    type CallerChannel,
    type CapabilityEffect,
    type CapabilityLabel,
    type ComponentName,
    type ConfirmationMode,
    type DecisionRecord,
    type NotificationLevel,
    type Requester,
    type RevisionRef,
    type RevisionTrace,
    type Signal,
    type SignalSource,
    type TaintLabel,
} from "@wyco/core";
import {
    defer,
    firstValueFrom,
    from,
    fromEvent,
    map,
    of,
    pairwise,
    ReplaySubject,
    share,
    startWith,
    Subject,
    takeUntil,
    tap,
    throwIfEmpty,
    type Observable,
} from "rxjs";
import { EnvironmentStore } from "../apps/environment-store.js";
import {
    RevisionError,
    RevisionStore,
    canonicalJson,
    type AccessGrant,
    type EnvironmentIds,
    type Revision,
    type RevisionDecision,
    type RevisionListing,
    type RevisionProposal,
    type RevisionStatus,
} from "../apps/revisions.js";
import { SessionRegistry, type Caller, type ComponentSession } from "../apps/sessions.js";
import { AppSlot, type RunnableRevision, type SlotProvider, type WaitingUpdate } from "../apps/slots.js";
import { appIdProblem, type DiskAppStore, type PersistedAppRecord } from "../apps/storage.js";
import { generateComponentEnvironment, type GeneratedComponentEnvironment } from "../build/codegen.js";
import {
    CapabilityRegistry,
    type CapabilityInvoker,
    type RegisteredCapability,
} from "../sources/registry.js";
import { accessInForce, approvedAccess, type RecordedApp } from "./access.js";
import { ApprovalBroker, ApprovalError } from "./approvals.js";
import { AuditLog, POLICY, USER } from "./audit.js";
import { agentCallPolicy } from "./difc.js";
import {
    environmentIds,
    environmentsToSave,
    refuseImpossibleLimits,
    resolveEnvironments,
    withOnlyTiers,
    type CapabilityUse,
    type Environments,
} from "./environments.js";
import {
    changesAtSource,
    diffManifestEscalation,
    traceGrants,
    type ComparedApp,
} from "./escalation.js";
import { projectValue } from "./projector.js";
import { SlidingWindowRateLimiter } from "./ratelimit.js";
import { askForTier, onlyTier } from "./tiers.js";
import { misfit, SchemaValidator } from "./validator.js";

/**
 * An application in three separate parts. The agent works on the draft. A draft that is complete
 * and builds becomes an update, and waits if the user has to decide. Only `active` ever runs.
 */
export interface AppRecord {
    id: string;
    lifecycle: ApplicationLifecycle;

    /** The draft: the agent's latest manifest and source, which may be unfinished. */
    plannedManifest: ApplicationManifest;
    environments: Partial<Record<ComponentName, GeneratedComponentEnvironment>>;
    sources: { watcher?: string; view?: string };

    /** Where the other two parts live, and how to follow them. */
    readonly slot: SlotProvider;
    readonly waiting: WaitingUpdate | null;
    readonly active: RunnableRevision | null;
    /**
     * What ran before, if there is no longer a record of what the user allowed it. It can't run, and
     * nothing is made up in place of the record: the user has to allow the app again.
     */
    lost: LostApproval | null;
    /** What the latest update would have used, if the user turned it down. */
    declined: EnvironmentIds | null;

    props: Record<string, unknown>;
    updatedAt: number;
}

/** A version of an app to build again from its own source, for the user to decide on. */
export interface VersionToRenew {
    manifest: ApplicationManifest;
    sources: Partial<Record<ComponentName, string>>;
    viewCheck?: Revision["view_check"];
    submittedBy?: Requester;
}

export interface LostApproval extends VersionToRenew {
    /** Null for an app from before there were revisions. */
    revisionId: string | null;
}

type ShownDecision = Omit<RevisionDecision, "access_from">;

/** One entry in an app's list of updates. Trusted Shell only. */
export interface RevisionSummary {
    id: string;
    number: number;
    created_at: number;
    origin: Revision["origin"];
    /**
     * `unfinished` was saved before all its code was written, so it can never be approved. `outdated`
     * can't be decided on, because a source says something else now.
     */
    status: RevisionStatus | "unfinished" | "outdated";
    decision: ShownDecision | null;
    view_check: Revision["view_check"] | null;
    /** Missing when the saved files are damaged. */
    version: string | null;
    /** Compared with the revision it was made from, or null when that is not possible. */
    changes: RevisionChanges | null;
}

export interface RevisionChanges {
    /** Why it needed a decision. Empty when it asks for no more access. */
    reasons: string[];
    /** Capabilities it no longer uses. */
    removed: string[];
    /** Components whose source was added, changed or removed. */
    components: string[];
}

/** Which update gave an app the access it has to one capability. Trusted Shell only. */
export interface AccessOrigin {
    capability_id: string;
    /** Null when that is not known. */
    granted_by: Pick<RevisionSummary, "id" | "number" | "decision"> | null;
}

export interface SubmitUpdateResult {
    status: "active" | "awaiting_approval";
    revision: RunnableRevision;
    reasons: string[];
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
    environments: Partial<Record<ComponentName, GeneratedComponentEnvironment>>;
    requires_reapproval: boolean;
    escalation_reasons: string[];
}

export interface GateInvokeResult {
    status: "ok" | "awaiting_approval" | "rate_limited" | "error";
    signal?: Signal<unknown>;
    required_confirmation?: ConfirmationMode;
    /** Identifies the pending user decision. Never proof that it was approved. */
    request_id?: string;
    retry_after_ms?: number;
    channel?: CallerChannel;
    code?: string;
    message?: string;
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
    /** Missing for a call by an agent. */
    app_id?: string;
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

interface AppCallParams {
    sessionId: string;
    capabilityId: string;
    input: unknown;
    /** Id of a confirmation the user already approved for this exact call. */
    confirmationId?: string;
    nowMs?: number;
}

interface AuthorizedAppCall {
    caller: Caller;
    use: CapabilityUse;
    invoker: CapabilityInvoker;
}

/** An app's call did run, and it says so: whoever thinks that an action failed may repeat it. */
export class HeldAnswerError extends Error {
    readonly code = "ANSWER_HELD";

    constructor(capabilityId: string) {
        super(`"${capabilityId}" did run, but wyco held back its answer. The Trusted Shell says why.`);
    }
}

/** What a caller may receive of a capability. */
type Disclosed = Pick<CapabilityUse, "id" | "shape" | "labels" | "tier" | "shows">;

export type AppCallRefusal =
    | { status: "awaiting_approval"; required_confirmation: ConfirmationMode; request_id?: string }
    | { status: "rate_limited"; retry_after_ms: number; code: string; message: string }
    | { status: "error"; code: string; message: string };

export type AppCallResult = { status: "ok"; signal$: Observable<Signal<unknown>> } | AppCallRefusal;

/** The caller was replaced by an update, or closed. A view that is still current may ask again. */
const SESSION_ENDED = {
    status: "error",
    code: "SESSION_ENDED",
    message: "This version of the app is no longer in use",
} as const;

/** Whether an agent has to ask before it changes the props of an app that can do this. */
function isPrivileged(use: { labels: readonly CapabilityLabel[]; effect: CapabilityEffect }): boolean {
    return use.labels.includes("sensitive") || use.labels.includes("external") || use.effect !== "none";
}

function versionOf({ manifest, files, view_check: viewCheck, submitted_by: submittedBy }: Pick<
    Revision,
    "manifest" | "files" | "view_check" | "submitted_by"
>): VersionToRenew {
    const sources = { view: files.view?.source, watcher: files.watcher?.source };
    return { manifest, sources, viewCheck, submittedBy };
}

function refTo({ id, number }: RunnableRevision): RevisionRef {
    return { revision_id: id, revision_number: number };
}

function shownDecision(decision: RevisionDecision | null | undefined): ShownDecision | null {
    return decision ? { outcome: decision.outcome, by: decision.by, at: decision.at } : null;
}

/** An app that has nothing to run is still a plan, whatever it was before. */
function lifecycleAtStart(saved: ApplicationLifecycle, isInstalled: boolean): ApplicationLifecycle {
    if (!isInstalled) {
        return "planned";
    }
    return saved === "planned" ? "approved" : saved;
}

function taintOf(labels: readonly CapabilityLabel[]): TaintLabel[] {
    return labels.filter((label): label is TaintLabel => label !== "external");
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
    private readonly revisions?: RevisionStore;
    private readonly environments?: EnvironmentStore;
    private readonly slots = new Map<string, AppSlot>();
    /** Where the access of a revision came from, by its ID. */
    private readonly grants = new Map<string, AccessGrant[]>();
    /** Ending a session also withdraws the questions it was asking the user. */
    private readonly sessions = new SessionRegistry(({ id }) =>
        this.approvals.withdraw(({ sessionId }) => sessionId === id),
    );
    private readonly newSlots = new Subject<SlotProvider>();

    /** The slot of every app: those known now, then each new one. */
    readonly slots$: Observable<SlotProvider> = defer(() =>
        this.newSlots.pipe(startWith(...this.slots.values())),
    );

    private readonly apps = new Map<string, AppRecord>();
    private readonly viewJsonEntries: ViewJsonEntry[] = [];
    private readonly viewJsonListeners = new Set<(entry: ViewJsonEntry) => void>();
    private readonly propsListeners = new Set<(ev: PropsAppliedEvent) => void>();
    private shellErrors: ShellErrorEntry[] = [];
    private readonly notifyRateLimitPerMinute: number;

    constructor(opts: WycoGateOptions = {}) {
        this.registry = opts.registry ?? new CapabilityRegistry();
        this.approvals = opts.approvals ?? new ApprovalBroker();
        this.validator = opts.validator ?? new SchemaValidator();
        this.rateLimiter = opts.rateLimiter ?? new SlidingWindowRateLimiter();
        this.audit = opts.audit ?? new AuditLog();
        this.store = opts.store;
        this.revisions = opts.store && new RevisionStore(opts.store.rootDir);
        this.environments = opts.store && new EnvironmentStore(opts.store.rootDir);
        this.notifyRateLimitPerMinute = opts.notifyRateLimitPerMinute ?? 30;
        this.registry.changes$.subscribe((changed) => this.followSources(changed));
    }

    /** Cuts off what goes by what a source said before, and lets every app know. */
    private followSources(changed: ReadonlySet<string>): void {
        this.approvals.withdraw(
            ({ kind, status, target }) =>
                kind === "agent_call" && status === "awaiting_confirmation" && changed.has(target),
        );
        for (const record of this.apps.values()) {
            record.environments = this.environmentsOrNone(record.plannedManifest);
            this.slotOf(record.id).refresh();
        }
    }

    /** Reloads previously persisted apps from DiskAppStore into memory. */
    hydrateFromStore(): AppRecord[] {
        if (!this.store) return [];
        this.deleteRemoved();
        const persisted = this.store.loadAllApps();
        const restored: AppRecord[] = [];

        for (const item of persisted) {
            const revisions = this.loadRevisions(item);
            if (!revisions) {
                continue;
            }

            const { active, waiting, lost, declined } = revisions;
            this.slotOf(item.id).publish({
                active,
                waiting: waiting && this.waitingUpdate(active, waiting),
            });
            const record = this.recordOf({
                id: item.id,
                lifecycle: lifecycleAtStart(item.lifecycle, active !== null),
                plannedManifest: item.plannedManifest,
                environments: this.environmentsOrNone(item.plannedManifest),
                sources: item.sources,
                lost,
                declined,
                props: item.props,
                updatedAt: item.updated_at,
            });
            this.apps.set(record.id, record);
            restored.push(record);
        }

        return restored;
    }

    /**
     * An app's saved revisions. Returns null when they are damaged: running a different version than
     * the user approved would be worse than not running.
     */
    private loadRevisions(
        item: PersistedAppRecord,
    ): (Pick<AppRecord, "active" | "lost" | "declined"> & { waiting: RunnableRevision | null }) | null {
        const { revisions } = this;
        if (!revisions) {
            return null;
        }

        try {
            const saved = revisions.active(item.id);
            const active = saved && this.runnableOrNull(saved);
            const proposed = revisions.waiting(item.id);
            const listings = revisions.list(item.id);
            const [latest] = listings;
            const grants = listings.find(({ status }) => status === "active")?.decision?.access_from;
            if (saved && grants) {
                this.grants.set(saved.id, grants);
            }
            return {
                active,
                waiting: proposed && this.runnableOrNull(proposed),
                lost: active ? null : this.lostApproval(item, saved),
                declined: latest?.status === "declined" ? (latest.environments ?? {}) : null,
            };
        } catch (err) {
            if (!(err instanceof RevisionError)) {
                throw err;
            }
            console.error(`wyco daemon could not load "${item.id}": ${err.message}`);
            return null;
        }
    }

    /** A saved revision that can run, or null if there is no record of what it may use. */
    private runnableOrNull(revision: Revision): RunnableRevision | null {
        let access = this.savedAccess(revision);
        if (access instanceof RevisionError && revision.environments) {
            this.saveTodaysAccess(revision.manifest);
            access = this.savedAccess(revision);
        }
        if (access instanceof RevisionError) {
            console.error(`wyco daemon can't run "${revision.app_id}": ${access.message}`);
            return null;
        }
        return { ...revision, access };
    }

    /**
     * Brings back a lost record if nothing changed since. The ID of a record is the digest of what it
     * holds, so one with the same ID is that record. Any other is of no use to the revision.
     */
    private saveTodaysAccess(manifest: ApplicationManifest): void {
        try {
            this.environments?.saveAll(this.resolveAccess(manifest));
        } catch {
            // A source is not connected, so there is nothing to compare
        }
    }

    /** What a revision was saved with, or why that is not known. */
    private savedAccess(revision: Revision): Environments | RevisionError {
        try {
            return this.environments?.of(revision) ?? {};
        } catch (err) {
            if (err instanceof RevisionError) {
                return err;
            }
            throw err;
        }
    }

    private lostApproval(item: PersistedAppRecord, saved: Revision | null): LostApproval | null {
        if (saved) {
            return { ...versionOf(saved), revisionId: saved.id };
        }

        // Approved before there were revisions
        const { frozenManifest: manifest, sources } = item;
        const hasRevisions = this.revisions?.installation(item.id) != null;
        return manifest && !hasRevisions ? { revisionId: null, manifest, sources } : null;
    }

    /** Works out the reasons each time, so a restart cannot hide one from the user. */
    private waitingUpdate(active: RunnableRevision | null, revision: RunnableRevision): WaitingUpdate {
        return { revision, reasons: active ? this.reasonsBetween(active, revision) : [] };
    }

    /** Why the user has to decide on a change from one version of an app to another. */
    private reasonsBetween(before: RecordedApp, after: RecordedApp): string[] {
        return diffManifestEscalation(this.comparable(before), this.comparable(after));
    }

    private comparable(app: RecordedApp): ComparedApp {
        return { manifest: app.manifest, access: approvedAccess(app, this.registry) };
    }

    /** What the calls of an app go by now, by capability ID. */
    accessInForce(app: RecordedApp): Map<string, CapabilityUse> {
        return accessInForce(app, this.registry);
    }

    /**
     * The version of an app to build again and offer to the user, or null if there is nothing to
     * offer: the update they were to decide on, or else what ran before, if a change in a source or a
     * lost record keeps them from it. Not if they have already turned down the same access.
     */
    versionToRenew(appId: string): VersionToRenew | null {
        const { active, lost, declined, slot } = this.mustGetApp(appId);
        if (slot.waiting) {
            return null;
        }
        if (slot.proposed) {
            return versionOf(slot.proposed.revision);
        }

        const paused = active && slot.pausedBy.length > 0 ? versionOf(active) : null;
        const version = lost ?? paused;
        if (!version || !declined) {
            return version;
        }
        const access = environmentIds(this.resolveAccess(version.manifest));
        return canonicalJson(access) === canonicalJson(declined) ? null : version;
    }

    /**
     * An app is privileged if either its running or its proposed manifest is, so proposing a
     * capability-free manifest cannot unlock props on the approved app that is still running.
     */
    private isRecordPrivileged(record: AppRecord): boolean {
        const versions = [record.waiting?.revision, record.active].filter((version) => version != null);
        const uses = versions.flatMap((version) => [...this.accessInForce(version).values()]);
        const planned = record.plannedManifest.capabilities.map(({ id }) => this.registry.get(id)?.descriptor);
        // Nothing is known about a planned capability whose source is not connected
        return uses.some(isPrivileged) || planned.some((cap) => !cap || isPrivileged(cap));
    }

    /** The manifest to show for an app: the one waiting for a decision, or else the one in force. */
    shownManifest(record: AppRecord): ApplicationManifest {
        const shown = record.waiting?.revision ?? record.active;
        return shown?.manifest ?? record.plannedManifest;
    }

    /**
     * Digest of exactly what the shell displays for approval, including which revision it is, and what
     * its access means now.
     */
    approvalDigest(record: AppRecord): string {
        const revision = record.waiting?.revision;
        const access = revision ? [...this.accessInForce(revision).values()] : [];
        return crypto
            .createHash("sha256")
            .update(JSON.stringify([revision?.id ?? null, this.shownManifest(record), access, record.props]))
            .digest("hex");
    }

    onPropsApplied(listener: (ev: PropsAppliedEvent) => void): () => void {
        this.propsListeners.add(listener);
        return () => {
            this.propsListeners.delete(listener);
        };
    }

    /** Why calls by agents failed, and which answers were held back from apps. Trusted Shell only. */
    listShellErrors(): ShellErrorEntry[] {
        return this.shellErrors.map((e) => ({ ...e }));
    }

    private addShellError(entry: Omit<ShellErrorEntry, "at">): void {
        // An app may call again and again, which would push out everything else
        const others = this.shellErrors.filter(({ at: _, ...other }) => !isDeepStrictEqual(other, entry));
        this.shellErrors = [...others, { ...entry, at: Date.now() }].slice(-50);
    }

    /** Keeps the agent's source in the draft. Nothing that runs reads it. */
    saveDraft(appId: string, sources: { watcher?: string; view?: string }): AppRecord {
        const record = this.mustGetApp(appId);
        record.sources = { ...record.sources, ...sources };
        record.updatedAt = Date.now();
        this.persistApp(record);
        return record;
    }

    /**
     * Saves a complete, built update as a revision. It becomes active at once when it needs no more
     * access than the active one. Otherwise it waits, in place of any update that waited before.
     */
    submitUpdate(appId: string, update: RevisionProposal): SubmitUpdateResult {
        const record = this.mustGetApp(appId);
        const parent = record.active;
        if (update.parentId !== (parent?.id ?? null)) {
            throw new RevisionError("STALE_PARENT", `"${appId}" was updated since this change was made`);
        }

        const revision = this.saveRevision(record, update);
        const waiting = this.waitingUpdate(parent, revision);
        record.declined = null;

        if (parent === null || waiting.reasons.length > 0) {
            record.updatedAt = Date.now();
            this.persistApp(record);
            this.slotOf(appId).publish({ active: parent, waiting });
            return { status: "awaiting_approval", revision, reasons: waiting.reasons };
        }

        this.activate(record, revision, "policy");
        this.audit.record({
            ...POLICY,
            purpose: revision.manifest.purpose,
            action: `activate_revision:${appId}`,
            outcome: "granted",
            requested_by: revision.submitted_by,
            trace: this.traceOf(appId, revision),
            details: { parent_id: parent.id, version: revision.manifest.version },
        });
        return { status: "active", revision, reasons: [] };
    }

    private saveRevision(record: AppRecord, proposal: RevisionProposal): RunnableRevision {
        const access = this.accessBuiltFor(record.id, proposal);
        if (this.revisions && this.environments) {
            this.environments.saveAll(access);
            return { ...this.revisions.propose(record.id, proposal, record.lost?.revisionId), access };
        }

        const { slot } = record;
        return {
            id: `rev_${crypto.randomUUID()}`,
            installation_id: "inst_unsaved",
            number: Math.max(slot.active?.number ?? 0, slot.waiting?.revision.number ?? 0) + 1,
            parent_id: proposal.parentId,
            manifest: structuredClone(proposal.manifest),
            files: structuredClone(proposal.files),
            access,
            view_check: proposal.viewCheck,
            submitted_by: proposal.submittedBy,
        };
    }

    /**
     * What the code of an update was built against. Building takes a while, and a source can change
     * meanwhile. The user would then approve the new meaning, with code that was made for the old one.
     */
    private accessBuiltFor(appId: string, { manifest, environments }: RevisionProposal): Environments {
        let access: Environments = {};
        try {
            access = this.resolveAccess(manifest);
        } catch {
            // Something it uses is gone, which is a change too
        }
        if (canonicalJson(environmentIds(access)) !== canonicalJson(environments)) {
            throw new RevisionError(
                "STALE_SOURCE",
                `A source that "${appId}" uses changed while it was being built. It has to be submitted again`,
            );
        }
        return access;
    }

    /** What an app would be approved for today. */
    private resolveAccess(manifest: ApplicationManifest): Environments {
        return environmentsToSave(resolveEnvironments(manifest, this.registry));
    }

    /** The only place that changes what runs. */
    private activate(
        record: AppRecord,
        revision: RunnableRevision,
        by: RevisionDecision["by"],
    ): void {
        try {
            // First, because this fails if the saved revision was damaged or replaced
            this.revisions?.activate(record.id, revision.id, by, this.grantsOf(record.id, revision));
        } catch (err) {
            this.audit.record({
                // Also when the user allowed it: wyco is what refused. `by` says who allowed it
                ...POLICY,
                purpose: revision.manifest.purpose,
                action: `activate_revision:${record.id}`,
                outcome: "denied",
                requested_by: revision.submitted_by,
                trace: this.traceOf(record.id, revision),
                details: { by, reason: err instanceof RevisionError ? err.code : "not_saved" },
            });
            throw err;
        }

        if (record.lifecycle !== "running") {
            record.lifecycle = "approved";
        }
        record.lost = null;
        record.updatedAt = Date.now();
        this.persistApp(record, revision);

        this.slotOf(record.id).publish({ active: revision, waiting: null });
    }

    /**
     * Issues a session for a component of the active revision. Pass the key of the version that
     * will use it, to be refused if an update has replaced that one.
     */
    openSession(appId: string, component: ComponentName, key?: string): ComponentSession {
        const session = this.sessions.open(this.mustGetApp(appId).slot, component, key);
        const { active } = this.slotOf(appId);
        this.audit.record({
            actor: "app",
            actor_id: appId,
            purpose: active?.manifest.purpose ?? "",
            action: `start:${component}`,
            outcome: "granted",
            trace: this.activeTrace(appId, component),
        });
        return session;
    }

    /** What a record needs, so that it can be traced to one version of an app. */
    private traceOf(
        appId: string,
        revision: RunnableRevision,
        component?: string,
        capabilityId?: string,
    ): RevisionTrace {
        const grant =
            capabilityId &&
            this.grantsOf(appId, revision).find(
                (g) => g.component === component && g.capability_id === capabilityId,
            );
        return {
            app_id: appId,
            installation_id: revision.installation_id,
            ...refTo(revision),
            ...(component ? { component } : {}),
            ...(grant
                ? {
                      access_from: {
                          revision_id: grant.revision_id,
                          revision_number: grant.revision_number,
                      },
                  }
                : {}),
        };
    }

    private activeTrace(appId: string, component?: string, capabilityId?: string) {
        const active = this.apps.get(appId)?.active;
        return active ? this.traceOf(appId, active, component, capabilityId) : undefined;
    }

    /**
     * Where the access of a revision came from. It is saved with the decision that activates it. For
     * one that is about to be, or was before this was kept, it follows from the revision before it.
     */
    private grantsOf(appId: string, revision: RunnableRevision): AccessGrant[] {
        const known = this.grants.get(revision.id);
        if (known) {
            return known;
        }

        const { parent_id: parentId } = revision;
        const active = this.apps.get(appId)?.active;
        const parent = active?.id === parentId ? active : parentId && this.readRunnable(appId, parentId);

        let grants: AccessGrant[] = [];
        if (parent || !parentId) {
            const previous = parent
                ? { app: this.comparable(parent), grants: this.grantsOf(appId, parent) }
                : null;
            grants = traceGrants(refTo(revision), this.comparable(revision), previous);
        }
        this.grants.set(revision.id, grants);
        return grants;
    }

    /** For each capability in use, which update gave the app that access. */
    accessOrigins(appId: string): AccessOrigin[] {
        const { active } = this.mustGetApp(appId);
        if (!active) {
            return [];
        }

        const grants = this.grantsOf(appId, active);
        const decisions = this.revisions?.installation(appId)?.decisions ?? {};
        return active.manifest.capabilities.map(({ id, used_by: users }) => {
            // The app has all of it since the last of its components got it
            const given = grants
                .filter((grant) => grant.capability_id === id)
                .sort((a, b) => b.revision_number - a.revision_number);
            const [latest] = given;
            return {
                capability_id: id,
                granted_by:
                    latest && given.length === users.length
                        ? {
                              id: latest.revision_id,
                              number: latest.revision_number,
                              decision: shownDecision(decisions[latest.revision_id]),
                          }
                        : null,
            };
        });
    }

    /**
     * Tells an app from any earlier one with its ID, as the history does. Null if none of its updates
     * was ever finished, or if that can't be read.
     */
    installationId(appId: string): string | null {
        try {
            return this.revisions?.installation(appId)?.id ?? null;
        } catch {
            return null;
        }
    }

    /** Who is calling, or null if the session has ended or never existed. */
    callerOf(sessionId: string): Caller | null {
        return this.sessions.find(sessionId);
    }

    endSession(sessionId: string): void {
        this.sessions.end(sessionId);
    }

    /** The slot of an app, created the first time the app is seen. */
    private slotOf(appId: string): AppSlot {
        let slot = this.slots.get(appId);
        if (!slot) {
            slot = new AppSlot(appId, {
                accessInForce: (app) => this.accessInForce(app),
                changesAtSource: (app) => changesAtSource(app, this.registry),
            });
            this.slots.set(appId, slot);
            this.withdrawPropsOf(slot);
            this.newSlots.next(slot);
        }
        return slot;
    }

    /** The user allowed new props for the view they saw, and not for one that takes its place. */
    private withdrawPropsOf(slot: AppSlot): void {
        slot.component$("view")
            .pipe(pairwise())
            .subscribe(([before]) => {
                // Before there was a view, they could only be meant for the first one
                if (before) {
                    this.approvals.withdraw(({ kind, target }) => kind === "props" && target === slot.appId);
                }
            });
    }

    private recordOf(rest: Omit<AppRecord, "slot" | "active" | "waiting">): AppRecord {
        const slot = this.slotOf(rest.id);
        return {
            ...rest,
            slot,
            get active() {
                return slot.active;
            },
            get waiting() {
                return slot.waiting;
            },
        };
    }

    private mustGetApp(appId: string): AppRecord {
        const record = this.apps.get(appId);
        if (!record) {
            throw new Error(`Application "${appId}" not found`);
        }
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
        by: Requester;
        /** Open the app in the shell once the update is applied. */
        open?: boolean;
    }): PropsUpdateResult {
        const check = this.checkProps(params.appId, params.props);
        if (!check.ok) return check.error;

        if (params.by.actor !== "user" && this.isRecordPrivileged(check.record)) {
            const request_id = this.approvals.create({
                kind: "props",
                status: "awaiting_confirmation",
                required: "per_invocation",
                target: params.appId,
                actorId: params.by.actor_id,
                purpose: this.shownManifest(check.record).purpose,
                input: { props: params.props, open: params.open ?? false },
                trace: this.activeTrace(params.appId),
            });
            return { status: "awaiting_approval", required_confirmation: "per_invocation", request_id };
        }

        return this.applyProps(check.record, params.props, params.open ?? false, params.by);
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

        // An update that is not running yet must not decide which values the running view accepts
        const manifest = record.active?.manifest ?? this.shownManifest(record);
        const view = manifest.components.view;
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
        by: Requester,
    ): PropsUpdateResult {
        record.props = structuredClone(props);
        record.updatedAt = Date.now();
        this.persistApp(record);
        this.audit.record({
            ...by,
            purpose: this.shownManifest(record).purpose,
            action: `update_props:${record.id}`,
            outcome: "granted",
            trace: this.activeTrace(record.id),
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
            const { name, version, purpose, capabilities, components } = this.shownManifest(record);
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
                ...(record.waiting ? { awaiting_approval: true } : {}),
                ...(record.declined ? { last_update_declined: true } : {}),
                ...(record.slot.pausedBy.length > 0 ? { paused_by: record.slot.pausedBy } : {}),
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
            frozen: record.active !== null,
            last_update_declined: record.declined !== null,
            /** What its sources say now that the user never agreed to. It is paused if there is any. */
            paused_by: record.slot.pausedBy,
            privileged: this.isRecordPrivileged(record),
            manifest: structuredClone(record.plannedManifest),
            sources: structuredClone(record.sources),
            props: structuredClone(record.props),
            environments: structuredClone(record.environments),
            updated_at: record.updatedAt,
        };
    }

    private persistApp(record: AppRecord, active: RunnableRevision | null = record.active): void {
        if (!this.store) return;
        this.store.saveApp({
            id: record.id,
            lifecycle: record.lifecycle,
            plannedManifest: record.plannedManifest,
            frozenManifest: active?.manifest ?? null,
            props: record.props,
            sources: record.sources,
            updated_at: record.updatedAt,
        });
    }

    /** Type declarations for each component. Throws if a capability it uses is not available. */
    private generateEnvironments(manifest: ApplicationManifest): AppRecord["environments"] {
        const environments: AppRecord["environments"] = {};
        for (const environment of Object.values(resolveEnvironments(manifest, this.registry))) {
            environments[environment.component] = generateComponentEnvironment(environment);
        }
        return environments;
    }

    /** None if a capability is not available, so that an app can still be read and updated. */
    private environmentsOrNone(manifest: ApplicationManifest): AppRecord["environments"] {
        try {
            return this.generateEnvironments(manifest);
        } catch {
            return {};
        }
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
        const manifest = ApplicationManifestSchema.parse(withOnlyTiers(rawManifest, this.registry));
        refuseImpossibleLimits(manifest, this.registry);

        // An app from before this rule keeps its ID, so that it can still be updated
        const idProblem = this.apps.has(manifest.id) ? null : appIdProblem(manifest.id, this.apps.keys());
        if (idProblem) {
            throw new Error(idProblem);
        }

        const environments = this.generateEnvironments(manifest);
        const existing = this.apps.get(manifest.id);
        const active = existing?.active ?? null;
        const escalationReasons = active
            ? this.reasonsBetween(active, { manifest, access: this.resolveAccess(manifest) })
            : [];
        const requiresReapproval = active === null || escalationReasons.length > 0;

        // Only the draft changes: what runs, and what waits for the user, stay as they are
        const record = this.recordOf({
            id: manifest.id,
            lifecycle: existing?.lifecycle ?? "planned",
            plannedManifest: manifest,
            environments,
            sources: existing?.sources ?? {},
            lost: existing?.lost ?? null,
            declined: existing?.declined ?? null,
            props: existing?.props ?? {},
            updatedAt: Date.now(),
        });
        this.apps.set(manifest.id, record);
        this.persistApp(record);

        return {
            manifest,
            lifecycle: "planned",
            environments,
            requires_reapproval: requiresReapproval,
            escalation_reasons: escalationReasons,
        };
    }

    /**
     * Activates the waiting update. Pass the digest the user was shown so an update swapped in
     * between display and click is rejected.
     */
    approveApp(appId: string, expectedDigest?: string): { app: AppRecord; decision: DecisionRecord } {
        const record = this.mustGetApp(appId);
        const waiting = this.updateToDecide(record, expectedDigest);

        this.activate(record, waiting.revision, "user");
        const { manifest } = waiting.revision;

        const decision = this.audit.record({
            ...USER,
            purpose: manifest.purpose,
            action: "approve_manifest",
            outcome: "granted",
            requested_by: waiting.revision.submitted_by,
            trace: this.traceOf(appId, waiting.revision),
            details: {
                version: manifest.version,
                capabilities: manifest.capabilities.map((c) => `${c.id}@${c.tier}`),
            },
        });

        return { app: record, decision };
    }

    /**
     * Turns down the waiting update, and leaves what runs as it is. The saved revision stays in the
     * list of updates. Takes the digest the user was shown, like `approveApp`.
     */
    declineUpdate(appId: string, expectedDigest?: string): { app: AppRecord; decision: DecisionRecord } {
        const record = this.mustGetApp(appId);
        const { revision } = this.updateToDecide(record, expectedDigest);

        this.revisions?.decline(appId, revision.id);
        record.declined = environmentIds(revision.access);
        this.dropDeclinedDraft(record, revision);
        record.updatedAt = Date.now();
        this.persistApp(record);
        this.slotOf(appId).publish({ active: record.active, waiting: null });

        const decision = this.audit.record({
            ...USER,
            purpose: revision.manifest.purpose,
            action: "decline_update",
            outcome: "denied",
            requested_by: revision.submitted_by,
            trace: this.traceOf(appId, revision),
            details: { version: revision.manifest.version },
        });
        return { app: record, decision };
    }

    /**
     * Without this, the agent's next small fix would be built on the declined manifest, and ask for
     * the same access again. A newer plan is kept, and so is a new app, which has nothing to go
     * back to.
     */
    private dropDeclinedDraft(record: AppRecord, declined: RunnableRevision): void {
        const { active, plannedManifest } = record;
        if (!active || canonicalJson(plannedManifest) !== canonicalJson(declined.manifest)) {
            return;
        }

        record.plannedManifest = structuredClone(active.manifest);
        record.sources = {
            watcher: active.files.watcher?.source,
            view: active.files.view?.source,
        };
        record.environments = this.environmentsOrNone(active.manifest);
    }

    /**
     * Takes an app out of wyco, and deletes what is saved of it. What it did stays in the history. Its
     * views and program end because they follow the slot. Another app may get the ID later, with a slot
     * of its own.
     *
     * Throws, with nothing changed, if the folder of the app can't be taken away. False if some of its
     * files are still there: wyco tries again when it starts.
     */
    removeApp(appId: string): boolean {
        const app = this.mustGetApp(appId);
        const slot = this.slotOf(appId);
        const { purpose } = app.active?.manifest ?? this.shownManifest(app);
        const trace = this.activeTrace(appId);

        // First: if this fails, nothing has changed yet
        const folder = this.store?.removeApp(appId) ?? null;
        this.apps.delete(appId);
        this.slots.delete(appId);
        slot.publish({ active: null, waiting: null });
        // Those of an app without a view in use follow nothing
        this.approvals.withdraw(({ kind, target }) => kind === "props" && target === appId);
        this.shellErrors = this.shellErrors.filter(({ app_id: id }) => id !== appId);

        const record = () => {
            try {
                this.audit.record({
                    ...USER,
                    purpose,
                    action: `remove_app:${appId}`,
                    outcome: "granted",
                    trace,
                });
                return true;
            } catch {
                return false;
            }
        };
        const isRecorded = record();
        this.deleteRemoved();
        // On a full disk, there is only room for it now
        if (!isRecorded && !record()) {
            console.error(`wyco daemon could not write to the history that the user removed "${appId}"`);
        }
        return folder === null || !fs.existsSync(folder);
    }

    private deleteRemoved(): void {
        try {
            this.store?.deleteRemoved();
        } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            console.error(`wyco daemon could not delete all files of a removed app: ${reason}`);
        }
    }

    private updateToDecide(record: AppRecord, expectedDigest: string | undefined): WaitingUpdate {
        if (expectedDigest !== undefined && expectedDigest !== this.approvalDigest(record)) {
            throw new ApprovalError("CONFLICT", "The application changed since it was displayed");
        }
        if (!record.waiting) {
            throw new ApprovalError("CONFLICT", "The application has no finished update to decide on");
        }
        return record.waiting;
    }

    /** The latest updates, newest first, with what each one changed. */
    listRevisions(appId: string, limit = 10): RevisionSummary[] {
        const record = this.mustGetApp(appId);
        const { revisions } = this;
        if (!revisions) {
            return [];
        }

        const read = new Map<string, Revision | null>();
        const contentsOf = (revisionId: string): Revision | null => {
            let revision = read.get(revisionId);
            if (revision === undefined) {
                revision = this.readRevision(revisions, appId, revisionId);
                read.set(revisionId, revision);
            }
            return revision;
        };

        return revisions.list(appId).slice(0, limit).map((listing) => {
            const revision = contentsOf(listing.id);
            const parent = listing.parent_id ? contentsOf(listing.parent_id) : null;
            return {
                id: listing.id,
                number: listing.number,
                created_at: listing.created_at,
                origin: listing.origin,
                status: this.shownStatus(record, listing),
                decision: shownDecision(listing.decision),
                view_check: listing.view_check ?? null,
                version: revision?.manifest.version ?? null,
                changes: revision && parent && this.changesBetween(parent, revision),
            };
        });
    }

    private readRevision(revisions: RevisionStore, appId: string, revisionId: string): Revision | null {
        try {
            return revisions.get(appId, revisionId);
        } catch (err) {
            if (err instanceof RevisionError) {
                return null;
            }
            throw err;
        }
    }

    /** Null if it is damaged, or if there is no record of what it may use. */
    private readRunnable(appId: string, revisionId: string): RunnableRevision | null {
        const revision = this.revisions && this.readRevision(this.revisions, appId, revisionId);
        const access = revision && this.savedAccess(revision);
        return revision && access && !(access instanceof RevisionError) ? { ...revision, access } : null;
    }

    private shownStatus(record: AppRecord, listing: RevisionListing): RevisionSummary["status"] {
        const { id, status, environments } = listing;
        if (status !== "waiting" || record.waiting?.revision.id === id) {
            return status;
        }
        return environments ? "outdated" : "unfinished";
    }

    /** Null if there is no record of what one of them may use. */
    private changesBetween(before: Revision, after: Revision): RevisionChanges | null {
        const [was, is] = [this.savedAccess(before), this.savedAccess(after)];
        if (was instanceof RevisionError || is instanceof RevisionError) {
            return null;
        }

        const kept = new Set(after.manifest.capabilities.map((grant) => grant.id));
        const removed = before.manifest.capabilities.filter((grant) => !kept.has(grant.id));

        const names = new Set([...Object.keys(before.files), ...Object.keys(after.files)]);
        const components = [...names].filter(
            (name) => before.files[name]?.source !== after.files[name]?.source,
        );

        return {
            reasons: this.reasonsBetween({ ...before, access: was }, { ...after, access: is }),
            removed: removed.map((grant) => grant.id),
            components,
        };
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
        if (!app?.active) {
            return {
                ok: false,
                code: "APP_NOT_APPROVED",
                errors: [`Application "${appId}" is not approved`],
            };
        }
        const watcher = app.active.manifest.components.watcher;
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
                purpose: app.active.manifest.purpose,
                action: "watcher_emit",
                outcome: "denied",
                trace: this.activeTrace(appId, "watcher"),
                details: { reason: "invalid_output", error_count: validation.errors.length },
            });
            return {
                ok: false,
                code: "INVALID_OUTPUT",
                errors: validation.errors,
            };
        }

        const inForce = this.accessInForce(app.active);
        const sources = (app.active.access.watcher?.capabilities ?? []).map(({ id, tier, labels }): SignalSource => ({
            capability_id: id,
            disclosure_tier_id: tier,
            labels: taintOf(inForce.get(id)?.labels ?? labels),
        }));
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
            },
        };
    }

    /** Rate-limited local notification gate for `@wyco/core` `notify()`. */
    checkNotify(
        appId: string,
        level: NotificationLevel,
        nowMs = Date.now(),
    ): { allowed: boolean; retryAfterMs: number } {
        const trace = this.activeTrace(appId, "watcher");
        const rl = this.rateLimiter.checkAndConsume(
            `notify:${appId}:${trace?.installation_id}`,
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
                trace,
                details: { level, reason: "rate_limited" },
            });
        } else {
            this.audit.record({
                actor: "app",
                actor_id: appId,
                purpose: "local_notification",
                action: "notify",
                outcome: "granted",
                trace,
                details: { level },
            });
        }
        return { allowed: rl.allowed, retryAfterMs: rl.retryAfterMs };
    }

    /**
     * Everything an app's call must pass before it runs, whichever way it returns its result.
     * Records the decision here, before the call: a call that then fails may still have had effects.
     */
    private authorizeAppCall(
        params: AppCallParams,
    ): { ok: true; call: AuthorizedAppCall } | { ok: false; refusal: AppCallRefusal } {
        const caller = this.callerOf(params.sessionId);
        const active = caller && this.apps.get(caller.appId)?.active;
        const allowed = caller && active?.access[caller.component];
        if (!caller || !active || !allowed) {
            return { ok: false, refusal: SESSION_ENDED };
        }
        const { appId, component } = caller;
        const { capabilityId } = params;
        const { manifest } = active;
        const reg = this.registry.get(capabilityId);
        const isAllowed = allowed.capabilities.some(({ id }) => id === capabilityId);
        const use = isAllowed ? this.accessInForce(active).get(capabilityId) : undefined;
        const verb = (use ?? reg?.descriptor)?.shape === "stream" ? "stream" : "invoke";

        const record = (outcome: "granted" | "denied", details: Record<string, unknown>) => {
            this.audit.record({
                actor: "app",
                actor_id: appId,
                purpose: manifest.purpose,
                action: `${verb}:${capabilityId}`,
                outcome,
                trace: this.activeTrace(appId, component, capabilityId),
                details,
            });
        };
        const refuse = (reason: string, code: string, message: string) => {
            record("denied", { reason });
            return { ok: false as const, refusal: { status: "error" as const, code, message } };
        };

        if (!use) {
            return refuse(
                "outside_component_scope",
                "FORBIDDEN_CAPABILITY",
                `Component "${component}" is not allowed to invoke "${capabilityId}"`,
            );
        }

        if (!reg) {
            return refuse(
                "not_registered",
                "CAPABILITY_NOT_FOUND",
                `Capability "${capabilityId}" is not registered`,
            );
        }
        if (!reg.invoker) {
            return refuse(
                "no_invoker",
                "NO_INVOKER",
                `Capability "${capabilityId}" has no runtime invoker attached`,
            );
        }

        // What the source accepts now can differ from what was approved, and has to fit both
        const { user, app } = use.input_limits;
        const approvedCheck = this.validator.validateInput(use.input_schema, params.input, user, app);
        const inputCheck = approvedCheck.ok
            ? this.validator.validate(reg.descriptor.input_schema, params.input)
            : approvedCheck;
        if (!inputCheck.ok) {
            // The errors can quote the input, so only the caller gets them
            return refuse("invalid_input", "INVALID_INPUT", inputCheck.errors.join("; "));
        }

        // Enforce app-level DIFC & manifest confirmation rules before consuming rate-limit quota
        const pending = this.requireAppConfirmation(params, caller, manifest, use);
        if (pending) {
            if (!pending.request_id) {
                record("denied", { reason: "nobody_to_ask" });
            }
            return { ok: false, refusal: pending };
        }

        if (use.max_calls_per_minute !== undefined) {
            const rl = this.rateLimiter.checkAndConsume(
                `app:${appId}:${active.installation_id}:${capabilityId}`,
                use.max_calls_per_minute,
                params.nowMs,
            );
            if (!rl.allowed) {
                record("denied", { reason: "rate_limited", retry_after_ms: rl.retryAfterMs });
                return {
                    ok: false,
                    refusal: {
                        status: "rate_limited",
                        retry_after_ms: rl.retryAfterMs,
                        code: "RATE_LIMITED",
                        message: `Rate limit exceeded for "${capabilityId}"`,
                    },
                };
            }
        }

        record("granted", { tier: use.tier });
        return { ok: true, call: { caller, use, invoker: reg.invoker } };
    }

    /**
     * Checks an app's call, whatever its shape, and returns its values. A read starts when
     * subscribed to, and stops when the subscriber leaves or the caller's session ends.
     */
    callAsApp(params: AppCallParams): AppCallResult {
        const authorized = this.authorizeAppCall(params);
        if (!authorized.ok) {
            return authorized.refusal;
        }

        const { caller, use, invoker } = authorized.call;
        const slot = this.slotOf(caller.appId);
        const answer = (input: unknown) =>
            from(invoker(input)).pipe(tap((raw) => this.checkAnswer(slot, use, raw)));
        const signal$ = this.run(answer, use, params.input);
        if (isAction(use)) {
            return { status: "ok", signal$: onceToTheEnd(signal$) };
        }
        return { status: "ok", signal$: signal$.pipe(takeUntil(aborted(caller.ended))) };
    }

    /**
     * Throws if a source answers in another form than the app was approved with. It looks at the answer
     * before the tier cuts it: an error text in place of a list would be cut to an empty object.
     */
    private checkAnswer(
        slot: SlotProvider,
        { id, shape, shows, output_schema: approved }: CapabilityUse,
        raw: unknown,
    ): void {
        // Then nothing of the answer itself is passed on
        if (shape === "fire" || ("reduce" in shows && shows.reduce !== "full")) {
            return;
        }

        const found = misfit(raw, approved);
        if (!found) {
            return;
        }
        // The user may have removed the app since, and another one may have its ID by now
        if (this.slots.get(slot.appId) === slot) {
            const message = `did run, but its answer was held back. It isn't in the form you approved: answer${found}`;
            this.addShellError({ app_id: slot.appId, capability_id: id, message });
        }
        throw new HeldAnswerError(id);
    }

    /** `callAsApp` for a caller that wants one value. `left` aborts when it stops waiting for it. */
    async invokeAsApp({
        left = new AbortController().signal,
        ...params
    }: AppCallParams & { left?: AbortSignal }): Promise<GateInvokeResult> {
        const call = this.callAsApp(params);
        if (call.status !== "ok") {
            return call;
        }

        const signal$ = call.signal$.pipe(takeUntil(aborted(left)));
        let signal: Signal<unknown> | null;
        try {
            signal = await firstValueFrom(signal$, { defaultValue: null });
        } catch (err) {
            if (err instanceof HeldAnswerError) {
                return { status: "error", code: err.code, message: err.message };
            }
            throw err;
        }
        if (signal) {
            return { status: "ok", signal };
        }
        if (left.aborted) {
            return { status: "error", code: "CANCELLED", message: "Nobody waits for this call" };
        }
        if (!this.callerOf(params.sessionId)) {
            return SESSION_ENDED;
        }
        throw new Error(`"${params.capabilityId}" ended without a value`);
    }

    /**
     * The only place that runs a capability. Reduces each value to what the tier may disclose, and
     * adds where it came from.
     */
    private run(
        invoker: CapabilityInvoker,
        { id, shape, labels, tier, shows }: Disclosed,
        input: unknown,
    ): Observable<Signal<unknown>> {
        const source: SignalSource = {
            capability_id: id,
            disclosure_tier_id: tier,
            labels: taintOf(labels),
        };

        return defer(() => invoker(input)).pipe(
            map((raw) => ({
                value: shape === "fire" ? null : projectValue(raw, shows),
                sources: [source],
                timestamp: Date.now(),
            })),
        );
    }

    /**
     * Returns a pending result unless the user already confirmed this exact call. Workers have
     * no way to wait for a person, so only view calls create a decision for the shell.
     */
    private requireAppConfirmation(
        params: { capabilityId: string; input: unknown; confirmationId?: string },
        caller: Caller,
        manifest: ApplicationManifest,
        { tier: tierId, labels, asks }: CapabilityUse,
    ): {
        status: "awaiting_approval";
        required_confirmation: ConfirmationMode;
        request_id?: string;
    } | null {
        const { mode: required } = asks;
        if (required === "none") return null;
        // The session is part of it, so an update cannot use what the user confirmed for another
        const binding = JSON.stringify([
            caller.id,
            params.capabilityId,
            tierId,
            required,
            params.input ?? null,
        ]);
        if (this.approvals.consumeAppConfirmation(params.confirmationId, binding)) return null;

        const result = { status: "awaiting_approval" as const, required_confirmation: required };
        if (caller.component !== "view") return result;
        return {
            ...result,
            request_id: this.approvals.create({
                kind: "app_call",
                status: "awaiting_confirmation",
                required,
                target: params.capabilityId,
                tierId,
                labels,
                actorId: caller.appId,
                purpose: manifest.purpose,
                input: params.input,
                binding,
                sessionId: caller.id,
                trace: this.activeTrace(caller.appId, caller.component, params.capabilityId),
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

        const tierId = params.tier ?? onlyTier(reg.descriptor);
        if (tierId === undefined) {
            return { status: "error", code: "INVALID_TIER", message: askForTier(reg.descriptor) };
        }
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
            this.addShellError({ capability_id: call.capabilityId, message: error });
            return { ok: false as const, error };
        };

        if (!reg.invoker) {
            return fail("Capability has no runtime invoker attached");
        }

        // Before it runs: a call that then fails may still have had effects
        this.audit.record({
            actor: "agent",
            actor_id: call.actorId,
            purpose: call.purpose,
            action: `invoke:${call.capabilityId}`,
            outcome: "granted",
            details: { tier: call.tierId, channel: call.channel, ...(held ? { held: true } : {}) },
        });

        let signal: Signal<unknown>;
        try {
            const { descriptor, invoker } = reg;
            const shows = descriptor.tiers[call.tierId];
            const signal$ = this.run(invoker, { ...descriptor, tier: call.tierId, shows }, call.input);
            signal = await firstValueFrom(
                (isAction(descriptor) ? onceToTheEnd(signal$) : signal$).pipe(
                    throwIfEmpty(() => new Error("It ended without a value")),
                ),
            );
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
                id: `vj_${crypto.randomUUID()}`,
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
        const requester: Requester = {
            actor: req.kind === "app_call" ? "app" : "agent",
            actor_id: req.actorId,
        };
        this.audit.record({
            ...USER,
            purpose: req.purpose,
            action: `${stage === "release" ? "release" : "confirm"}:${req.target}`,
            outcome: decision === "approve" ? "granted" : "denied",
            requested_by: requester,
            trace: req.trace,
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
            this.applyProps(check.record, props, open, requester);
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

/** Emits when the signal aborts, or at once if it already has. */
function aborted(signal: AbortSignal): Observable<unknown> {
    return defer(() => (signal.aborted ? of(null) : fromEvent(signal, "abort")));
}

/**
 * Runs an action once, however many subscribe, and to its end even if they all leave. Cut off
 * halfway, nobody would know what it had done.
 */
function onceToTheEnd<T>(action$: Observable<T>): Observable<T> {
    return action$.pipe(
        share({
            connector: () => new ReplaySubject<T>(),
            resetOnComplete: false,
            resetOnError: false,
            resetOnRefCountZero: false,
        }),
    );
}
