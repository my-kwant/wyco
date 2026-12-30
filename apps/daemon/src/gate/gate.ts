import crypto from "node:crypto";
import fs from "node:fs";
import { isDeepStrictEqual } from "node:util";
import {
    UnitManifestSchema,
    UnitPlanSchema,
    isAction,
    type ApprovalDecision,
    type ApprovalStage,
    type ApprovalStatus,
    type CallerChannel,
    type CapabilityEffect,
    type CapabilityLabel,
    type ConfirmationMode,
    type DecisionRecord,
    type NotificationLevel,
    type Requester,
    type RevisionRef,
    type RevisionTrace,
    type Signal,
    type SignalSource,
    type TaintLabel,
    type UnitLifecycle,
    type UnitManifest,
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
    throwError,
    throwIfEmpty,
    type Observable,
} from "rxjs";
import { EnvironmentStore } from "../units/environment-store.js";
import {
    RevisionError,
    RevisionStore,
    canonicalJson,
    type AccessGrant,
    type Revision,
    type RevisionDecision,
    type RevisionListing,
    type RevisionProposal,
    type RevisionStatus,
} from "../units/revisions.js";
import { SessionRegistry, type Caller, type Session } from "../units/sessions.js";
import { UnitSlot, type RunnableRevision, type SlotProvider, type WaitingUpdate } from "../units/slots.js";
import { unitIdProblem, type DiskUnitStore, type SavedUnit } from "../units/storage.js";
import { generateDeclarations } from "../build/codegen.js";
import {
    CapabilityRegistry,
    UNITS,
    type CapabilityInvoker,
    type RegisteredCapability,
} from "../sources/registry.js";
import { accessInForce, approvedAccess, type RecordedUnit } from "./access.js";
import { ApprovalBroker, ApprovalError } from "./approvals.js";
import { AuditLog, POLICY, USER } from "./audit.js";
import { agentCallPolicy } from "./difc.js";
import {
    environmentId,
    environmentToSave,
    offerOf,
    refuseImpossibleLimits,
    resolveEnvironment,
    withOnlyTiers,
    type CapabilityUse,
    type DescribedEnvironment,
    type Environment,
} from "./environments.js";
import {
    changesAtSource,
    escalationReasons,
    traceGrants,
    type ComparedUnit,
} from "./escalation.js";
import { projectValue } from "./projector.js";
import { SlidingWindowRateLimiter } from "./ratelimit.js";
import { askForTier, onlyTier } from "./tiers.js";
import { UnitError, UnitSet, offeredBy, refuseCircles, usedFirst, type OtherUnits } from "./unit-set.js";
import { misfit, SchemaValidator, type ValidationResult } from "./validator.js";

/**
 * A unit in three separate parts. The agent works on the draft. A draft that builds becomes an update,
 * and waits if the user has to decide. Only `active` ever runs.
 */
export interface UnitRecord {
    id: string;
    lifecycle: UnitLifecycle;

    /** The draft: the agent's latest manifest and code, which may not fit each other yet. */
    plannedManifest: UnitManifest;
    /** What the draft could use now. Null while something in it is not available. */
    plannedAccess: DescribedEnvironment | null;
    source?: string;

    /** Where the other two parts live, and how to follow them. */
    readonly slot: SlotProvider;
    readonly waiting: WaitingUpdate | null;
    readonly active: RunnableRevision | null;
    /**
     * What ran before, if there is no longer a record of what the user allowed it. It can't run, and
     * nothing is made up in place of the record: the user has to allow the unit again.
     */
    lost: LostApproval | null;
    /** The environment of the latest update, if the user turned it down. */
    declined: string | null;

    /** What a view is given, from an agent or the user. */
    input: Record<string, unknown>;
    updatedAt: number;
}

/** A version of a unit to build from its source. */
export interface UnitVersion {
    manifest: UnitManifest;
    source: string;
    viewCheck?: Revision["view_check"];
    submittedBy?: Requester;
}

export interface LostApproval extends UnitVersion {
    revisionId: string;
}

type ShownDecision = Omit<RevisionDecision, "access_from">;

/** One entry in a unit's list of updates. Trusted Shell only. */
export interface RevisionSummary {
    id: string;
    number: number;
    created_at: number;
    /** `outdated` can't be decided on, because something that it uses changed since. */
    status: RevisionStatus | "outdated";
    decision: ShownDecision | null;
    view_check: Revision["view_check"] | null;
    /** Its saved files are, so it can't run. */
    is_damaged: boolean;
    /** Compared with the revision it was made from, or null when that is not possible. */
    changes: RevisionChanges | null;
}

export interface RevisionChanges {
    /** Why it needed a decision. Empty when it asks for no more access. */
    reasons: string[];
    /** Capabilities it no longer uses. */
    removed: string[];
    /** Whether its code is another one. */
    code: boolean;
}

/** Which update gave a unit the access it has to one capability. Trusted Shell only. */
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
    manifest: UnitManifest;
    /** The types of all that its code can use. */
    declarations: string;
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

export type InputUpdateResult =
    | { status: "ok"; input: Record<string, unknown> }
    | { status: "awaiting_approval"; required_confirmation: ConfirmationMode; request_id: string }
    | { status: "error"; code: string; message: string };

export interface InputAppliedEvent {
    unit_id: string;
    input: Record<string, unknown>;
    open: boolean;
}

export interface ShellErrorEntry {
    /** Missing for a call by an agent. */
    unit_id?: string;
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
    store?: DiskUnitStore;
    notifyRateLimitPerMinute?: number;
}

interface UnitCallParams {
    sessionId: string;
    capabilityId: string;
    input: unknown;
    /** Id of a confirmation the user already approved for this exact call. */
    confirmationId?: string;
    nowMs?: number;
}

interface AuthorizedUnitCall {
    caller: Caller;
    use: CapabilityUse;
    invoker: CapabilityInvoker;
}

/** A unit's call did run, and it says so: whoever thinks that an action failed may repeat it. */
export class HeldAnswerError extends Error {
    readonly code = "ANSWER_HELD";

    constructor(capabilityId: string) {
        super(`"${capabilityId}" did run, but wyco held back its answer. The Trusted Shell says why.`);
    }
}

/** What a caller may receive of a capability. */
type Disclosed = Pick<CapabilityUse, "id" | "shape" | "labels" | "tier" | "shows">;

export type UnitCallRefusal =
    | { status: "awaiting_approval"; required_confirmation: ConfirmationMode; request_id?: string }
    | { status: "rate_limited"; retry_after_ms: number; code: string; message: string }
    | { status: "error"; code: string; message: string };

export type UnitCallResult = { status: "ok"; signal$: Observable<Signal<unknown>> } | UnitCallRefusal;

/** The caller was replaced by an update, or closed. A view that is still current may ask again. */
const SESSION_ENDED = {
    status: "error",
    code: "SESSION_ENDED",
    message: "This version of the unit is no longer in use",
} as const;

/** Whether an agent has to ask before it gives another input to a unit that can do this. */
function isPrivileged(use: { labels: readonly CapabilityLabel[]; effect: CapabilityEffect }): boolean {
    return use.labels.includes("sensitive") || use.labels.includes("external") || use.effect !== "none";
}

function versionOf({ manifest, code, view_check: viewCheck, submitted_by: submittedBy }: Pick<
    Revision,
    "manifest" | "code" | "view_check" | "submitted_by"
>): UnitVersion {
    return { manifest, source: code.source, viewCheck, submittedBy };
}

function refTo({ id, number }: RunnableRevision): RevisionRef {
    return { revision_id: id, revision_number: number };
}

function shownDecision(decision: RevisionDecision | null | undefined): ShownDecision | null {
    return decision ? { outcome: decision.outcome, by: decision.by, at: decision.at } : null;
}

/** A unit that has nothing to run is still a plan, whatever it was before. */
function lifecycleAtStart(saved: UnitLifecycle, isInstalled: boolean): UnitLifecycle {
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
 * the direct agent call policy, unit DIFC, rate limiting, disk persistence, and audit logging.
 */
export class WycoGate {
    readonly registry: CapabilityRegistry;
    readonly approvals: ApprovalBroker;
    readonly validator: SchemaValidator;
    readonly rateLimiter: SlidingWindowRateLimiter;
    readonly audit: AuditLog;
    readonly store?: DiskUnitStore;
    private readonly revisions?: RevisionStore;
    private readonly environments?: EnvironmentStore;
    private readonly slots = new Map<string, UnitSlot>();
    /** Where the access of a revision came from, by its ID. */
    private readonly grants = new Map<string, AccessGrant[]>();
    /** Ending a session also withdraws the questions it was asking the user. */
    private readonly sessions = new SessionRegistry(({ id }) =>
        this.approvals.withdraw(({ sessionId }) => sessionId === id),
    );
    private readonly newSlots = new Subject<SlotProvider>();

    /** The slot of every unit: those known now, then each new one. */
    readonly slots$: Observable<SlotProvider> = defer(() =>
        this.newSlots.pipe(startWith(...this.slots.values())),
    );

    private readonly units = new Map<string, UnitRecord>();
    private readonly viewJsonEntries: ViewJsonEntry[] = [];
    private readonly viewJsonListeners = new Set<(entry: ViewJsonEntry) => void>();
    private readonly inputListeners = new Set<(ev: InputAppliedEvent) => void>();
    private shellErrors: ShellErrorEntry[] = [];
    private readonly notifyRateLimitPerMinute: number;
    private runUnit: (unitId: string) => Observable<unknown> = (unitId) =>
        throwError(() => new Error(`Nothing runs "${unitId}"`));

    /** The units as agents work on them. */
    private readonly drafts: OtherUnits = {
        find: (id) => {
            const unit = this.units.get(id);
            if (!unit) {
                return this.registry.get(id);
            }
            const { plannedManifest: manifest, plannedAccess: access } = unit;
            return access ? offeredBy(this.registry, id, manifest, access.capabilities) : undefined;
        },
        manifestOf: (id) => this.units.get(id)?.plannedManifest,
    };

    /** The units as they will be once the user allows every update that waits. */
    private readonly updates: OtherUnits = {
        find: (id) => {
            const update = this.units.get(id)?.waiting?.revision;
            return update
                ? offeredBy(this.registry, id, update.manifest, [...this.accessInForce(update).values()])
                : this.registry.get(id);
        },
        manifestOf: (id) => {
            const unit = this.units.get(id);
            return (unit?.waiting?.revision ?? unit?.active)?.manifest;
        },
    };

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
        this.registry.connect(UNITS, []);
        this.registry.changes$.subscribe((changed) => this.followSources(changed));
    }

    /** Sets what runs a unit in the background for as long as somebody follows it. */
    runUnitsWith(run: (unitId: string) => Observable<unknown>): void {
        this.runUnit = run;
    }

    /** Cuts off what goes by what a source said before, and lets every unit know. */
    private followSources(changed: ReadonlySet<string>): void {
        this.approvals.withdraw(
            ({ kind, status, target }) =>
                kind === "agent_call" && status === "awaiting_confirmation" && changed.has(target),
        );
        this.resolveDrafts();
        for (const slot of this.slots.values()) {
            slot.refresh();
        }
        // One that is paused by this, or goes on again, does the same to those that use it
        this.offerUnits();
    }

    /**
     * Offers the units that can run now to others, as one more source. Then all that holds for sources
     * holds for units: their types in the code, and that a unit pauses when what it uses changes.
     */
    private offerUnits(): void {
        const offered = [...this.units.values()].flatMap(({ id, active, slot }) => {
            if (!active || slot.pausedBy.length > 0) {
                return [];
            }
            const descriptor = offerOf(id, active.manifest, [...this.accessInForce(active).values()]);
            return descriptor ? [{ descriptor, declared: descriptor, invoker: () => this.runUnit(id) }] : [];
        });
        this.registry.replace(UNITS, offered);
    }

    private resolveDrafts(): void {
        const usesOf = (id: string) => Object.keys(this.drafts.manifestOf(id)?.uses ?? {});
        for (const id of usedFirst(this.units.keys(), usesOf)) {
            const unit = this.mustGetUnit(id);
            try {
                unit.plannedAccess = resolveEnvironment(unit.plannedManifest, this.drafts.find);
            } catch {
                // It can still be read and updated
                unit.plannedAccess = null;
            }
        }
    }

    /** Loads the units that were saved before wyco was started. */
    hydrateFromStore(): UnitRecord[] {
        if (!this.store) return [];
        this.deleteRemoved();
        const restored: UnitRecord[] = [];

        for (const { id, ...item } of this.store.loadAll()) {
            const revisions = this.loadRevisions(id);
            if (!revisions) {
                continue;
            }

            const { active, waiting, lost, declined } = revisions;
            this.slotOf(id).publish({
                active,
                waiting: waiting && this.waitingUpdate(active, waiting),
            });
            const lifecycle = lifecycleAtStart(item.lifecycle, active !== null);
            const record = this.recordOf({ ...item, id, lifecycle, plannedAccess: null, lost, declined });
            this.units.set(id, record);
            restored.push(record);
        }

        this.resolveDrafts();
        this.offerUnits();
        return restored;
    }

    /**
     * A unit's saved revisions. Returns null when they are damaged: running a different version than
     * the user approved would be worse than not running.
     */
    private loadRevisions(
        unitId: string,
    ): (Pick<UnitRecord, "active" | "lost" | "declined"> & { waiting: RunnableRevision | null }) | null {
        const { revisions } = this;
        if (!revisions) {
            return null;
        }

        try {
            const saved = revisions.active(unitId);
            const active = saved && this.runnableOrNull(saved);
            const proposed = revisions.waiting(unitId);
            const listings = revisions.list(unitId);
            const [latest] = listings;
            const grants = listings.find(({ status }) => status === "active")?.decision?.access_from;
            if (saved && grants) {
                this.grants.set(saved.id, grants);
            }
            return {
                active,
                waiting: proposed && this.runnableOrNull(proposed),
                lost: saved && !active ? { ...versionOf(saved), revisionId: saved.id } : null,
                declined: latest?.status === "declined" ? latest.environment : null,
            };
        } catch (err) {
            if (!(err instanceof RevisionError)) {
                throw err;
            }
            console.error(`wyco daemon could not load "${unitId}": ${err.message}`);
            return null;
        }
    }

    /** A saved revision that can run, or null if there is no record of what it may use. */
    private runnableOrNull(revision: Revision): RunnableRevision | null {
        let access = this.savedAccess(revision);
        if (access instanceof RevisionError) {
            this.saveTodaysAccess(revision.manifest);
            access = this.savedAccess(revision);
        }
        if (access instanceof RevisionError) {
            console.error(`wyco daemon can't run "${revision.unit_id}": ${access.message}`);
            return null;
        }
        return { ...revision, access };
    }

    /**
     * Brings back a lost record if nothing changed since. The ID of a record is the digest of what it
     * holds, so one with the same ID is that record. Any other is of no use to the revision.
     */
    private saveTodaysAccess(manifest: UnitManifest): void {
        try {
            this.environments?.save(environmentToSave(resolveEnvironment(manifest, this.registry.get)));
        } catch {
            // A source is not connected, so there is nothing to compare
        }
    }

    /** What a revision was saved with, or why that is not known. */
    private savedAccess({ environment }: Revision): Environment | RevisionError {
        try {
            // A saved revision comes from a store, and then there is one for these too
            return this.environments!.get(environment);
        } catch (err) {
            if (err instanceof RevisionError) {
                return err;
            }
            throw err;
        }
    }

    /** Works out the reasons each time, so a restart cannot hide one from the user. */
    private waitingUpdate(active: RunnableRevision | null, revision: RunnableRevision): WaitingUpdate {
        return { revision, reasons: active ? this.reasonsBetween(active, revision) : [] };
    }

    /** Why the user has to decide on a change from one version of a unit to another. */
    private reasonsBetween(before: RecordedUnit, after: RecordedUnit): string[] {
        return escalationReasons(this.comparable(before), this.comparable(after));
    }

    private comparable(unit: RecordedUnit): ComparedUnit {
        return { manifest: unit.manifest, access: approvedAccess(unit, this.registry) };
    }

    /** What the calls of a unit go by now, by capability ID. */
    accessInForce(unit: RecordedUnit): Map<string, CapabilityUse> {
        return accessInForce(unit, this.registry);
    }

    /**
     * The version of a unit to build again and offer to the user, or null if there is nothing to
     * offer: the update they were to decide on, or else what ran before, if a change in a source or a
     * lost record keeps them from it. Not if they have already turned down the same access.
     */
    versionToRenew(unitId: string): UnitVersion | null {
        const { active, lost, declined, slot } = this.mustGetUnit(unitId);
        if (slot.waiting) {
            return null;
        }
        if (slot.proposed) {
            return versionOf(slot.proposed.revision);
        }

        // One that is paused only because of another unit goes on once that one does
        const isStopped =
            active &&
            slot.pausedBy.length > 0 &&
            changesAtSource(active, this.registry, this.updates.find).length > 0;
        const paused = isStopped ? versionOf(active) : null;
        const version = lost ?? paused;
        if (!version || !declined) {
            return version;
        }
        const access = environmentToSave(resolveEnvironment(version.manifest, this.updates.find));
        return environmentId(access) === declined ? null : version;
    }

    /**
     * A unit is privileged if either its running or its proposed manifest is, so proposing a
     * capability-free manifest cannot unlock the input of the approved unit that is still running.
     */
    private isRecordPrivileged(record: UnitRecord): boolean {
        const versions = [record.waiting?.revision, record.active].filter((version) => version != null);
        const uses = versions.flatMap((version) => [...this.accessInForce(version).values()]);
        const planned = Object.keys(record.plannedManifest.uses).map((id) => this.drafts.find(id)?.descriptor);
        // Nothing is known about a planned capability whose source is not connected
        return uses.some(isPrivileged) || planned.some((cap) => !cap || isPrivileged(cap));
    }

    /** The manifest to show for a unit: the one waiting for a decision, or else the one in force. */
    shownManifest(record: UnitRecord): UnitManifest {
        const shown = record.waiting?.revision ?? record.active;
        return shown?.manifest ?? record.plannedManifest;
    }

    /**
     * The updates that one click covers, each after those that it uses: this one, those that it uses,
     * and those that use it. None could be of use, or go on, without the others.
     */
    updatesWith(unitId: string): string[] {
        const waiting = new Map(
            this.listUnits().flatMap(({ id, waiting: update }) => (update ? [[id, update]] : [])),
        );
        const usesOf = (id: string) => Object.keys(waiting.get(id)?.revision.manifest.uses ?? {});

        const together = new Set<string>();
        const add = (id: string) => {
            if (!waiting.has(id) || together.has(id)) {
                return;
            }
            together.add(id);
            usesOf(id).forEach(add);
            [...waiting.keys()].filter((other) => usesOf(other).includes(id)).forEach(add);
        };
        add(unitId);
        // Sorted, so that it is the same for each of them
        return usedFirst([...together].sort(), usesOf);
    }

    /**
     * Digest of exactly what the shell displays for approval, including which revisions it is about,
     * and what their access means now.
     */
    approvalDigest({ id }: UnitRecord): string {
        const together = this.updatesWith(id);
        const shown = (together.length > 0 ? together : [id]).map((unitId) => {
            const record = this.mustGetUnit(unitId);
            const revision = record.waiting?.revision;
            const access = revision ? [...this.accessInForce(revision).values()] : [];
            return [unitId, revision?.id ?? null, this.shownManifest(record), access, record.input];
        });
        return crypto.createHash("sha256").update(JSON.stringify(shown)).digest("hex");
    }

    onInputApplied(listener: (ev: InputAppliedEvent) => void): () => void {
        this.inputListeners.add(listener);
        return () => {
            this.inputListeners.delete(listener);
        };
    }

    /** Why calls by agents failed, and which answers were held back from units. Trusted Shell only. */
    listShellErrors(): ShellErrorEntry[] {
        return this.shellErrors.map((e) => ({ ...e }));
    }

    private addShellError(entry: Omit<ShellErrorEntry, "at">): void {
        // A unit may call again and again, which would push out everything else
        const others = this.shellErrors.filter(({ at: _, ...other }) => !isDeepStrictEqual(other, entry));
        this.shellErrors = [...others, { ...entry, at: Date.now() }].slice(-50);
    }

    /** Keeps the agent's source in the draft. Nothing that runs reads it. */
    saveDraft(unitId: string, source: string): void {
        const record = this.mustGetUnit(unitId);
        record.source = source;
        record.updatedAt = Date.now();
        this.persistUnit(record);
    }

    /** Works out units that are about to be updated together. Throws a `UnitError` if one can't be. */
    unitSet(manifests: ReadonlyMap<string, UnitManifest>): UnitSet {
        return new UnitSet(this.registry, this.updates, manifests);
    }

    /**
     * The other units that can't go on once a set is in use, because of what they get from it. They have
     * to be built again with it.
     */
    unitsStoppedBy(set: UnitSet): Map<string, UnitVersion> {
        const stopped = new Map<string, UnitVersion>();
        for (const { id, slot, active } of this.units.values()) {
            const revision = slot.proposed?.revision ?? active;
            if (!revision || set.environments.has(id)) {
                continue;
            }
            const usesSet = Object.keys(revision.manifest.uses).some((used) => set.environments.has(used));
            if (usesSet && changesAtSource(revision, this.registry, set.find).length > 0) {
                stopped.set(id, versionOf(revision));
            }
        }
        return stopped;
    }

    /**
     * Saves complete, built updates as revisions. Each becomes active at once when it needs no more
     * access than the active one, and uses no unit whose update waits. Otherwise it waits, in place of
     * any update that waited before.
     */
    submitUpdates(proposals: ReadonlyMap<string, RevisionProposal>): Map<string, SubmitUpdateResult> {
        for (const [unitId, { parentId }] of proposals) {
            if (parentId !== (this.mustGetUnit(unitId).active?.id ?? null)) {
                throw new RevisionError("STALE_PARENT", `"${unitId}" was updated since this change was made`);
            }
        }

        const accesses = this.accessBuiltFor(proposals);
        const results = [...accesses].map(([unitId, access]) => {
            const update = proposals.get(unitId)!;
            return [unitId, this.submitUpdate(this.mustGetUnit(unitId), update, access)] as const;
        });
        return new Map(results);
    }

    /**
     * What the code of updates was built against. Building takes a while, and a source can change
     * meanwhile. The user would then approve the new meaning, with code that was made for the old one.
     */
    private accessBuiltFor(proposals: ReadonlyMap<string, RevisionProposal>): Map<string, Environment> {
        const manifests = new Map([...proposals].map(([id, { manifest }]) => [id, manifest]));
        const accesses = new Map<string, Environment>();
        try {
            for (const [id, environment] of this.unitSet(manifests).environments) {
                accesses.set(id, environmentToSave(environment));
            }
        } catch {
            // Something they use is gone, which is a change too
        }
        for (const [id, { environment }] of proposals) {
            const access = accesses.get(id);
            if (!access || environmentId(access) !== environment) {
                throw new RevisionError(
                    "STALE_SOURCE",
                    `Something that "${id}" uses changed while it was being built. It has to be submitted again`,
                );
            }
        }
        return accesses;
    }

    private submitUpdate(
        record: UnitRecord,
        update: RevisionProposal,
        access: Environment,
    ): SubmitUpdateResult {
        const { id: unitId, active: parent } = record;
        const revision = this.saveRevision(record, update, access);
        const waiting = this.waitingUpdate(parent, revision);
        record.declined = null;

        // Its code was built for what that one is going to be
        const usesWaiting = Object.keys(revision.manifest.uses).some((id) => this.units.get(id)?.waiting);
        if (parent === null || waiting.reasons.length > 0 || usesWaiting) {
            record.updatedAt = Date.now();
            this.persistUnit(record);
            this.slotOf(unitId).publish({ active: parent, waiting });
            return { status: "awaiting_approval", revision, reasons: waiting.reasons };
        }

        this.activate(record, revision, "policy");
        this.audit.record({
            ...POLICY,
            purpose: revision.manifest.purpose,
            action: `activate_revision:${unitId}`,
            outcome: "granted",
            requested_by: revision.submitted_by,
            trace: this.traceOf(unitId, revision),
            details: { parent_id: parent.id },
        });
        return { status: "active", revision, reasons: [] };
    }

    private saveRevision(
        record: UnitRecord,
        proposal: RevisionProposal,
        access: Environment,
    ): RunnableRevision {
        if (this.revisions && this.environments) {
            this.environments.save(access);
            return { ...this.revisions.propose(record.id, proposal, record.lost?.revisionId), access };
        }

        const { slot } = record;
        return {
            id: `rev_${crypto.randomUUID()}`,
            installation_id: "inst_unsaved",
            number: Math.max(slot.active?.number ?? 0, slot.waiting?.revision.number ?? 0) + 1,
            parent_id: proposal.parentId,
            manifest: structuredClone(proposal.manifest),
            code: structuredClone(proposal.code),
            access,
            view_check: proposal.viewCheck,
            submitted_by: proposal.submittedBy,
        };
    }

    /** The only place that changes what runs. */
    private activate(
        record: UnitRecord,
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
        this.persistUnit(record);

        this.slotOf(record.id).publish({ active: revision, waiting: null });
        this.offerUnits();
    }

    /**
     * Issues a session for the active revision. Pass the key of the version that will use it, to be
     * refused if an update has replaced that one.
     */
    openSession(unitId: string, key?: string): Session {
        const session = this.sessions.open(this.mustGetUnit(unitId).slot, key);
        this.audit.record({
            actor: "unit",
            actor_id: unitId,
            purpose: this.slotOf(unitId).active?.manifest.purpose ?? "",
            action: "start",
            outcome: "granted",
            trace: this.activeTrace(unitId),
        });
        return session;
    }

    /** What a record needs, so that it can be traced to one version of a unit. */
    private traceOf(unitId: string, revision: RunnableRevision, capabilityId?: string): RevisionTrace {
        const grant =
            capabilityId &&
            this.grantsOf(unitId, revision).find(({ capability_id: id }) => id === capabilityId);
        return {
            unit_id: unitId,
            installation_id: revision.installation_id,
            ...refTo(revision),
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

    private activeTrace(unitId: string, capabilityId?: string) {
        const active = this.units.get(unitId)?.active;
        return active ? this.traceOf(unitId, active, capabilityId) : undefined;
    }

    /**
     * Where the access of a revision came from. It is saved with the decision that activates it. For
     * one that is about to be, it follows from the revision before it.
     */
    private grantsOf(unitId: string, revision: RunnableRevision): AccessGrant[] {
        const known = this.grants.get(revision.id);
        if (known) {
            return known;
        }

        const { parent_id: parentId } = revision;
        const active = this.units.get(unitId)?.active;
        const parent = active?.id === parentId ? active : null;

        let grants: AccessGrant[] = [];
        if (parent || !parentId) {
            const previous = parent
                ? { unit: this.comparable(parent), grants: this.grantsOf(unitId, parent) }
                : null;
            grants = traceGrants(refTo(revision), this.comparable(revision), previous);
        }
        this.grants.set(revision.id, grants);
        return grants;
    }

    /** For each capability in use, which update gave the unit that access. */
    accessOrigins(unitId: string): AccessOrigin[] {
        const { active } = this.mustGetUnit(unitId);
        if (!active) {
            return [];
        }

        const grants = this.grantsOf(unitId, active);
        const decisions = this.revisions?.installation(unitId)?.decisions ?? {};
        return Object.keys(active.manifest.uses).map((id) => {
            const grant = grants.find(({ capability_id: granted }) => granted === id);
            return {
                capability_id: id,
                granted_by: grant
                    ? {
                          id: grant.revision_id,
                          number: grant.revision_number,
                          decision: shownDecision(decisions[grant.revision_id]),
                      }
                    : null,
            };
        });
    }

    /**
     * Tells a unit from any earlier one with its ID, as the history does. Null if none of its updates
     * was ever finished, or if that can't be read.
     */
    installationId(unitId: string): string | null {
        try {
            return this.revisions?.installation(unitId)?.id ?? null;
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

    /** The slot of a unit, created the first time the unit is seen. */
    private slotOf(unitId: string): UnitSlot {
        let slot = this.slots.get(unitId);
        if (!slot) {
            slot = new UnitSlot(unitId, {
                accessInForce: (unit) => this.accessInForce(unit),
                changesAtSource: (unit) => changesAtSource(unit, this.registry),
                changesOnceApproved: (unit) => changesAtSource(unit, this.registry, this.updates.find),
            });
            this.slots.set(unitId, slot);
            this.withdrawInputOf(slot);
            this.newSlots.next(slot);
        }
        return slot;
    }

    /** The user allowed a new input for the view they saw, and not for one that takes its place. */
    private withdrawInputOf(slot: UnitSlot): void {
        slot.current$.pipe(pairwise()).subscribe(([before]) => {
            // Before there was a view, it could only be meant for the first one
            if (before) {
                this.approvals.withdraw(({ kind, target }) => kind === "input" && target === slot.unitId);
            }
        });
    }

    private recordOf(rest: Omit<UnitRecord, "slot" | "active" | "waiting">): UnitRecord {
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

    private mustGetUnit(unitId: string): UnitRecord {
        const record = this.units.get(unitId);
        if (!record) {
            throw new Error(`Unit "${unitId}" not found`);
        }
        return record;
    }

    /**
     * Gives a view another input.
     * - Without asking, for units with no privileged capability.
     * - Otherwise one from an agent waits for the user, who sees the new values first.
     */
    updateInput(params: {
        unitId: string;
        input: Record<string, unknown>;
        by: Requester;
        /** Open the unit in the shell once the input is applied. */
        open?: boolean;
    }): InputUpdateResult {
        const { unitId, input, by, open = false } = params;
        const check = this.checkInput(unitId, input);
        if (!check.ok) return check.error;

        if (by.actor !== "user" && this.isRecordPrivileged(check.record)) {
            const request_id = this.approvals.create({
                kind: "input",
                status: "awaiting_confirmation",
                required: "per_invocation",
                target: unitId,
                actorId: by.actor_id,
                purpose: this.shownManifest(check.record).purpose,
                input: { input, open },
                trace: this.activeTrace(unitId),
            });
            return { status: "awaiting_approval", required_confirmation: "per_invocation", request_id };
        }

        return this.applyInput(check.record, input, open, by);
    }

    private checkInput(
        unitId: string,
        input: Record<string, unknown>,
    ):
        | { ok: true; record: UnitRecord }
        | { ok: false; error: { status: "error"; code: string; message: string } } {
        const fail = (code: string, message: string) => ({
            ok: false as const,
            error: { status: "error" as const, code, message },
        });
        const record = this.units.get(unitId);
        if (!record) return fail("UNIT_NOT_FOUND", `Unit "${unitId}" not found`);

        // An update that is not running yet must not decide which values the running view accepts
        const manifest = record.active?.manifest ?? this.shownManifest(record);
        if (manifest.runs !== "screen") return fail("NO_VIEW", `"${unitId}" does not run on the screen`);

        if (manifest.input) {
            const res = this.validator.validate(manifest.input, input);
            if (!res.ok) return fail("INVALID_INPUT", res.errors.join("; "));
        }
        return { ok: true, record };
    }

    private applyInput(
        record: UnitRecord,
        input: Record<string, unknown>,
        open: boolean,
        by: Requester,
    ): InputUpdateResult {
        record.input = structuredClone(input);
        record.updatedAt = Date.now();
        this.persistUnit(record);
        this.audit.record({
            ...by,
            purpose: this.shownManifest(record).purpose,
            action: `update_input:${record.id}`,
            outcome: "granted",
            trace: this.activeTrace(record.id),
            details: { privileged: this.isRecordPrivileged(record) },
        });
        for (const cb of this.inputListeners) {
            cb({ unit_id: record.id, input: structuredClone(input), open });
        }
        return { status: "ok", input: structuredClone(input) };
    }

    /** Short listing for agents: enough to pick a unit, without its whole manifest or runtime state. */
    listUnitsForAgent() {
        return this.listUnits().map((record) => {
            const { purpose, runs, uses, input, output } = this.shownManifest(record);
            return {
                id: record.id,
                purpose,
                runs,
                lifecycle: record.lifecycle,
                uses: Object.fromEntries(Object.entries(uses).map(([id, { tier }]) => [id, tier])),
                ...(input ? { input: structuredClone(input) } : {}),
                ...(output ? { output: structuredClone(output) } : {}),
                // The listed access is only proposed until the user approves it
                ...(record.waiting ? { awaiting_approval: true } : {}),
                ...(record.declined ? { last_update_declined: true } : {}),
                ...(record.slot.pausedBy.length > 0 ? { paused_by: record.slot.pausedBy } : {}),
            };
        });
    }

    /**
     * All that an agent needs to go on with a unit, also one that another agent made: its manifest,
     * source, declarations, and the input that an agent or the user gave it. Never what it read, nor
     * what it wrote to its log.
     */
    getUnitForRecall(unitId: string) {
        const record = this.units.get(unitId);
        if (!record) return undefined;
        const { plannedManifest: manifest, plannedAccess, source, input } = record;
        return {
            id: record.id,
            lifecycle: record.lifecycle,
            approved: record.active !== null,
            last_update_declined: record.declined !== null,
            /** What its sources say now that the user never agreed to. It is paused if there is any. */
            paused_by: record.slot.pausedBy,
            privileged: this.isRecordPrivileged(record),
            manifest: structuredClone(manifest),
            source,
            input: structuredClone(input),
            declarations: plannedAccess && generateDeclarations(plannedAccess),
            updated_at: record.updatedAt,
        };
    }

    private persistUnit({ id, lifecycle, plannedManifest, source, input, updatedAt }: UnitRecord): void {
        this.store?.saveUnit({ id, lifecycle, plannedManifest, source, input, updatedAt });
    }

    getUnit(unitId: string): UnitRecord | undefined {
        return this.units.get(unitId);
    }

    listUnits(): UnitRecord[] {
        return [...this.units.values()];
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

    /** Takes over plans for one or more units, by ID. Only drafts change: what runs, and what waits, stays. */
    planUnits(plan: unknown): Record<string, PlanResult> {
        const { units } = UnitPlanSchema.parse(plan);
        const manifests = new Map<string, UnitManifest>();
        for (const [id, raw] of Object.entries(units)) {
            const idProblem = unitIdProblem(id, [...this.units.keys(), ...Object.keys(units)]);
            if (idProblem) {
                throw new Error(idProblem);
            }
            try {
                const manifest = UnitManifestSchema.parse(withOnlyTiers(raw, this.registry.get));
                refuseImpossibleLimits(manifest, this.registry.get);
                manifests.set(id, manifest);
            } catch (err) {
                throw new UnitError(id, err instanceof Error ? err.message : String(err));
            }
        }

        const { environments } = new UnitSet(this.registry, this.drafts, manifests);
        const results: Record<string, PlanResult> = {};
        for (const [id, environment] of environments) {
            const manifest = manifests.get(id)!;
            const existing = this.units.get(id);
            const active = existing?.active ?? null;
            const reasons = active
                ? this.reasonsBetween(active, { manifest, access: environmentToSave(environment) })
                : [];
            const record = this.recordOf({
                id,
                lifecycle: existing?.lifecycle ?? "planned",
                plannedManifest: manifest,
                plannedAccess: environment,
                source: existing?.source,
                lost: existing?.lost ?? null,
                declined: existing?.declined ?? null,
                input: existing?.input ?? {},
                updatedAt: Date.now(),
            });
            this.units.set(id, record);
            this.persistUnit(record);

            const usesWaiting = Object.keys(manifest.uses).some(
                (used) => results[used]?.requires_reapproval || this.units.get(used)?.waiting,
            );
            results[id] = {
                manifest,
                declarations: generateDeclarations(environment),
                requires_reapproval: active === null || reasons.length > 0 || usesWaiting,
                escalation_reasons: reasons,
            };
        }
        // For those that use them
        this.resolveDrafts();
        return results;
    }

    /**
     * Activates the waiting update, with the others that belong to it. Pass the digest the user was
     * shown so an update swapped in between display and click is rejected.
     */
    approveUnit(unitId: string, expectedDigest?: string): DecisionRecord[] {
        const updates = this.updatesToDecide(unitId, expectedDigest);
        // An update that kept them from using each other may be gone since they were made
        const manifests = new Map(updates.map(([{ id }, { manifest }]) => [id, manifest]));
        const usesOf = (id: string) =>
            Object.keys((manifests.get(id) ?? this.units.get(id)?.active?.manifest)?.uses ?? {});
        refuseCircles(manifests.keys(), usesOf);

        return updates.map(([record, revision]) => {
            this.activate(record, revision, "user");
            return this.audit.record({
                ...USER,
                purpose: revision.manifest.purpose,
                action: "approve_manifest",
                outcome: "granted",
                requested_by: revision.submitted_by,
                trace: this.traceOf(record.id, revision),
                details: {
                    uses: Object.entries(revision.manifest.uses).map(([id, { tier }]) => `${id}@${tier}`),
                },
            });
        });
    }

    /**
     * Turns down the waiting update, with the others that belong to it, and leaves what runs as it is.
     * The saved revisions stay in the lists of updates. Takes the digest the user was shown, like
     * `approveUnit`.
     */
    declineUpdate(unitId: string, expectedDigest?: string): DecisionRecord[] {
        const declined = this.updatesToDecide(unitId, expectedDigest).map(([record, revision]) => {
            this.revisions?.decline(record.id, revision.id);
            record.declined = environmentId(revision.access);
            this.dropDeclinedDraft(record, revision);
            record.updatedAt = Date.now();
            this.persistUnit(record);
            this.slotOf(record.id).publish({ active: record.active, waiting: null });
            return this.audit.record({
                ...USER,
                purpose: revision.manifest.purpose,
                action: "decline_update",
                outcome: "denied",
                requested_by: revision.submitted_by,
                trace: this.traceOf(record.id, revision),
            });
        });
        this.resolveDrafts();
        return declined;
    }

    /**
     * Without this, the agent's next small fix would be built on the declined manifest, and ask for
     * the same access again. A newer plan is kept, and so is a new unit, which has nothing to go
     * back to.
     */
    private dropDeclinedDraft(record: UnitRecord, declined: RunnableRevision): void {
        const { active, plannedManifest } = record;
        if (!active || canonicalJson(plannedManifest) !== canonicalJson(declined.manifest)) {
            return;
        }

        record.plannedManifest = structuredClone(active.manifest);
        record.source = active.code.source;
    }

    /**
     * Takes a unit out of wyco, and deletes what is saved of it. What it did stays in the history. Its
     * views and program end because they follow the slot. Another unit may get the ID later, with a slot
     * of its own.
     *
     * Throws, with nothing changed, if the folder of the unit can't be taken away. False if some of its
     * files are still there: wyco tries again when it starts.
     */
    removeUnit(unitId: string): boolean {
        const unit = this.mustGetUnit(unitId);
        const slot = this.slotOf(unitId);
        const { purpose } = unit.active?.manifest ?? this.shownManifest(unit);
        const trace = this.activeTrace(unitId);

        // First: if this fails, nothing has changed yet
        const folder = this.store?.removeUnit(unitId) ?? null;
        this.units.delete(unitId);
        this.slots.delete(unitId);
        slot.publish({ active: null, waiting: null });
        // Those of a unit that nothing runs of yet follow nothing
        this.approvals.withdraw(({ kind, target }) => kind === "input" && target === unitId);
        this.shellErrors = this.shellErrors.filter(({ unit_id: id }) => id !== unitId);
        this.resolveDrafts();
        this.offerUnits();

        const record = () => {
            try {
                this.audit.record({
                    ...USER,
                    purpose,
                    action: `remove_unit:${unitId}`,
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
            console.error(`wyco daemon could not write to the history that the user removed "${unitId}"`);
        }
        return folder === null || !fs.existsSync(folder);
    }

    private deleteRemoved(): void {
        try {
            this.store?.deleteRemoved();
        } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            console.error(`wyco daemon could not delete all files of a removed unit: ${reason}`);
        }
    }

    private updatesToDecide(
        unitId: string,
        expectedDigest: string | undefined,
    ): Array<[UnitRecord, RunnableRevision]> {
        const record = this.mustGetUnit(unitId);
        if (expectedDigest !== undefined && expectedDigest !== this.approvalDigest(record)) {
            throw new ApprovalError("CONFLICT", "The unit changed since it was displayed");
        }
        const updates = this.updatesWith(unitId).map((id): [UnitRecord, RunnableRevision] => {
            const member = this.mustGetUnit(id);
            return [member, member.waiting!.revision];
        });
        if (updates.length === 0) {
            throw new ApprovalError("CONFLICT", "The unit has no finished update to decide on");
        }
        return updates;
    }

    /** The latest updates, newest first, with what each one changed. */
    listRevisions(unitId: string, limit = 10): RevisionSummary[] {
        const record = this.mustGetUnit(unitId);
        const { revisions } = this;
        if (!revisions) {
            return [];
        }

        const read = new Map<string, Revision | null>();
        const contentsOf = (revisionId: string): Revision | null => {
            let revision = read.get(revisionId);
            if (revision === undefined) {
                revision = this.readRevision(revisions, unitId, revisionId);
                read.set(revisionId, revision);
            }
            return revision;
        };

        return revisions.list(unitId).slice(0, limit).map((listing) => {
            const revision = contentsOf(listing.id);
            const parent = listing.parent_id ? contentsOf(listing.parent_id) : null;
            return {
                id: listing.id,
                number: listing.number,
                created_at: listing.created_at,
                status: this.shownStatus(record, listing),
                decision: shownDecision(listing.decision),
                view_check: listing.view_check ?? null,
                is_damaged: revision === null,
                changes: revision && parent && this.changesBetween(parent, revision),
            };
        });
    }

    private readRevision(revisions: RevisionStore, unitId: string, revisionId: string): Revision | null {
        try {
            return revisions.get(unitId, revisionId);
        } catch (err) {
            if (err instanceof RevisionError) {
                return null;
            }
            throw err;
        }
    }

    private shownStatus(record: UnitRecord, listing: RevisionListing): RevisionSummary["status"] {
        const isOutdated = listing.status === "waiting" && record.waiting?.revision.id !== listing.id;
        return isOutdated ? "outdated" : listing.status;
    }

    /** Null if there is no record of what one of them may use. */
    private changesBetween(before: Revision, after: Revision): RevisionChanges | null {
        const [was, is] = [this.savedAccess(before), this.savedAccess(after)];
        if (was instanceof RevisionError || is instanceof RevisionError) {
            return null;
        }

        return {
            reasons: this.reasonsBetween({ ...before, access: was }, { ...after, access: is }),
            removed: Object.keys(before.manifest.uses).filter((id) => !(id in after.manifest.uses)),
            code: before.code.source !== after.code.source,
        };
    }

    /** Whether a unit may send a value to those that follow it. */
    checkOutput(unitId: string, value: unknown): ValidationResult {
        const manifest = this.units.get(unitId)?.active?.manifest;
        if (!manifest?.output) {
            // Then nobody can follow it either
            return { ok: true, errors: [] };
        }

        const checked = this.validator.validateOutput(manifest.output.schema, value);
        if (!checked.ok) {
            this.audit.record({
                actor: "unit",
                actor_id: unitId,
                purpose: manifest.purpose,
                action: "emit",
                outcome: "denied",
                trace: this.activeTrace(unitId),
                details: { reason: "invalid_output", error_count: checked.errors.length },
            });
        }
        return checked;
    }

    /** Rate-limited local notification gate for `@wyco/core` `notify()`. */
    checkNotify(
        unitId: string,
        level: NotificationLevel,
        nowMs = Date.now(),
    ): { allowed: boolean; retryAfterMs: number } {
        const trace = this.activeTrace(unitId);
        const rl = this.rateLimiter.checkAndConsume(
            `notify:${unitId}:${trace?.installation_id}`,
            this.notifyRateLimitPerMinute,
            nowMs,
        );
        if (!rl.allowed) {
            this.audit.record({
                actor: "unit",
                actor_id: unitId,
                purpose: "local_notification",
                action: "notify",
                outcome: "denied",
                trace,
                details: { level, reason: "rate_limited" },
            });
        } else {
            this.audit.record({
                actor: "unit",
                actor_id: unitId,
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
     * Everything a unit's call must pass before it runs, whichever way it returns its result.
     * Records the decision here, before the call: a call that then fails may still have had effects.
     */
    private authorizeUnitCall(
        params: UnitCallParams,
    ): { ok: true; call: AuthorizedUnitCall } | { ok: false; refusal: UnitCallRefusal } {
        const caller = this.callerOf(params.sessionId);
        const active = caller && this.units.get(caller.unitId)?.active;
        if (!caller || !active) {
            return { ok: false, refusal: SESSION_ENDED };
        }
        const { unitId } = caller;
        const { capabilityId } = params;
        const { manifest } = active;
        const reg = this.registry.get(capabilityId);
        const use = this.accessInForce(active).get(capabilityId);
        const verb = (use ?? reg?.descriptor)?.shape === "stream" ? "stream" : "invoke";

        const record = (outcome: "granted" | "denied", details: Record<string, unknown>) => {
            this.audit.record({
                actor: "unit",
                actor_id: unitId,
                purpose: manifest.purpose,
                action: `${verb}:${capabilityId}`,
                outcome,
                trace: this.activeTrace(unitId, capabilityId),
                details,
            });
        };
        const refuse = (reason: string, code: string, message: string) => {
            record("denied", { reason });
            return { ok: false as const, refusal: { status: "error" as const, code, message } };
        };

        if (!use) {
            return refuse(
                "not_granted",
                "FORBIDDEN_CAPABILITY",
                `"${unitId}" is not allowed to use "${capabilityId}"`,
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
        const { user, unit } = use.input_limits;
        const approvedCheck = this.validator.validateInput(use.input_schema, params.input, user, unit);
        const inputCheck = approvedCheck.ok
            ? this.validator.validate(reg.descriptor.input_schema, params.input)
            : approvedCheck;
        if (!inputCheck.ok) {
            // The errors can quote the input, so only the caller gets them
            return refuse("invalid_input", "INVALID_INPUT", inputCheck.errors.join("; "));
        }

        // Enforce unit-level DIFC & manifest confirmation rules before consuming rate-limit quota
        const pending = this.requireUnitConfirmation(params, caller, manifest, use);
        if (pending) {
            if (!pending.request_id) {
                record("denied", { reason: "nobody_to_ask" });
            }
            return { ok: false, refusal: pending };
        }

        if (use.max_calls_per_minute !== undefined) {
            const rl = this.rateLimiter.checkAndConsume(
                `unit:${unitId}:${active.installation_id}:${capabilityId}`,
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
     * Checks a unit's call, whatever its shape, and returns its values. A read starts when
     * subscribed to, and stops when the subscriber leaves or the caller's session ends.
     */
    callAsUnit(params: UnitCallParams): UnitCallResult {
        const authorized = this.authorizeUnitCall(params);
        if (!authorized.ok) {
            return authorized.refusal;
        }

        const { caller, use, invoker } = authorized.call;
        const slot = this.slotOf(caller.unitId);
        const answer = (input: unknown) =>
            from(invoker(input)).pipe(tap((raw) => this.checkAnswer(slot, use, raw)));
        const signal$ = this.run(answer, use, params.input);
        if (isAction(use)) {
            return { status: "ok", signal$: onceToTheEnd(signal$) };
        }
        return { status: "ok", signal$: signal$.pipe(takeUntil(aborted(caller.ended))) };
    }

    /**
     * Throws if a source answers in another form than the unit was approved with. It looks at the answer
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
        // The user may have removed the unit since, and another one may have its ID by now
        if (this.slots.get(slot.unitId) === slot) {
            const message = `did run, but its answer was held back. It isn't in the form you approved: answer${found}`;
            this.addShellError({ unit_id: slot.unitId, capability_id: id, message });
        }
        throw new HeldAnswerError(id);
    }

    /** `callAsUnit` for a caller that wants one value. `left` aborts when it stops waiting for it. */
    async invokeAsUnit({
        left = new AbortController().signal,
        ...params
    }: UnitCallParams & { left?: AbortSignal }): Promise<GateInvokeResult> {
        const call = this.callAsUnit(params);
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
        const sources = this.sourcesOf({ id, tier, labels });
        return defer(() => invoker(input)).pipe(
            map((raw) => ({
                value: shape === "fire" ? null : projectValue(raw, shows),
                sources,
                timestamp: Date.now(),
            })),
        );
    }

    /** Where values come from. Those of a unit come from all that it can read itself. */
    private sourcesOf({ id, tier, labels }: Pick<CapabilityUse, "id" | "tier" | "labels">): SignalSource[] {
        const unit = this.units.get(id)?.active;
        const read = unit
            ? [...this.accessInForce(unit).values()].flatMap((use) => this.sourcesOf(use))
            : [];
        return read.length > 0
            ? read
            : [{ capability_id: id, disclosure_tier_id: tier, labels: taintOf(labels) }];
    }

    /**
     * Returns a pending result unless the user already confirmed this exact call. Workers have
     * no way to wait for a person, so only view calls create a decision for the shell.
     */
    private requireUnitConfirmation(
        params: { capabilityId: string; input: unknown; confirmationId?: string },
        caller: Caller,
        manifest: UnitManifest,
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
        if (this.approvals.consumeUnitConfirmation(params.confirmationId, binding)) return null;

        const result = { status: "awaiting_approval" as const, required_confirmation: required };
        if (caller.runs !== "screen") return result;
        return {
            ...result,
            request_id: this.approvals.create({
                kind: "unit_call",
                status: "awaiting_confirmation",
                required,
                target: params.capabilityId,
                tierId,
                labels,
                actorId: caller.unitId,
                purpose: manifest.purpose,
                input: params.input,
                binding,
                sessionId: caller.id,
                trace: this.activeTrace(caller.unitId, params.capabilityId),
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

        if (reg.descriptor.server_id === UNITS) {
            const message = "Agents can't call units yet. Call the capabilities that it uses instead";
            return { status: "error", code: "UNIT_NOT_CALLABLE", message };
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
            actor: req.kind === "unit_call" ? "unit" : "agent",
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
        if (decision === "decline" || stage === "release" || req.kind === "unit_call") {
            return { status: req.status };
        }

        if (req.kind === "input") {
            const { input, open } = req.input as { input: Record<string, unknown>; open: boolean };
            // The unit may have been replanned while the request waited
            const check = this.checkInput(req.target, input);
            if (!check.ok) {
                this.approvals.fail(id, check.error.message);
                return { status: "failed" };
            }
            this.applyInput(check.record, input, open, requester);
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
