import crypto from "node:crypto";
import fs from "node:fs";
import {
    type ApprovalDecision,
    type ApprovalKind,
    type ApprovalStage,
    type ApprovalStatus,
    type AskReason,
    type CapabilityLabel,
    type ConfirmationMode,
    type DecisionRecord,
    type Requester,
    type RevisionRef,
    type RevisionTrace,
    type UnitLifecycle,
    type UnitManifest,
} from "@wyco/core";
import { runsPerCall } from "@wyco/core/shell";
import {
    defer,
    of,
    pairwise,
    startWith,
    Subject,
    throwError,
    type Observable,
} from "rxjs";
import type { Caller } from "../units/caller.js";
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
import { UnitSlot, type RunnableRevision, type SlotProvider, type WaitingUpdate } from "../units/slots.js";
import { unitIdProblem, type DiskUnitStore } from "../units/storage.js";
import { generateDeclarations } from "../build/codegen.js";
import { CapabilityRegistry, CORE, UNITS, type CapabilityInvoker } from "../sources/registry.js";
import {
    accessInForce,
    approvedAccess,
    callsOf,
    changesByStart,
    onlyPerCall,
    readableBy,
    stillUnasked,
    type FindUnit,
    type RecordedUnit,
    type UnitCall,
} from "./access.js";
import { AgentPermissions } from "./agent-permissions.js";
import { AgentSwitching } from "./agent-switching.js";
import { ApprovalBroker, ApprovalError } from "./approvals.js";
import { AuditLog, POLICY, USER } from "./audit.js";
import { CallGate } from "./calls.js";
import { DeviceChoices } from "./device-choices.js";
import {
    environmentId,
    environmentToSave,
    refuseImpossibleLimits,
    resolveEnvironment,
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
import { Inbox } from "./inbox.js";
import { readManifest, readPlan } from "./planned.js";
import { refuseNeeded, staysOff, turnedOffIn, turnOff, withoutAccess, withoutUses } from "./turned-off.js";
import { UnitError, UnitSet, connectedTo, offeredBy, refuseCircles, usedFirst, type OtherUnits } from "./unit-set.js";
import { SchemaValidator } from "./validator.js";

/** What an agent works on. The user isn't asked about it, and nothing that runs reads it. */
export interface Draft {
    manifest: UnitManifest;
    /** Missing until an agent has sent some. It may not work yet, or not fit the manifest. */
    source?: string;
    /** What to open a view with, once this is submitted. Missing if that stays as it is. */
    input?: Record<string, unknown>;
    /** Made-up values for the check of a view, by the ID of what it uses. */
    sample_data?: Record<string, unknown>;
}

/** The latest update, if the user turned it down. */
export interface DeclinedUpdate {
    /** The ID of the environment that it asked for. */
    environment: string;
    /** What they said they don't want, by ID. Empty if they didn't say. */
    unwanted: readonly string[];
}

/**
 * A unit in three separate parts. The agent works on the draft. Once it submits that, the draft becomes an
 * update, and waits if the user has to decide. Only `active` ever runs.
 */
export interface UnitRecord {
    id: string;
    lifecycle: UnitLifecycle;

    /** Null if the agent has changed nothing since it last submitted. Replaced with each change. */
    draft: Readonly<Draft> | null;
    /** What an agent goes on from: the draft, or else what was submitted last. */
    readonly latest: Pick<Draft, "manifest" | "source">;
    /** What the latest version could use now. Null while something in it is not available. */
    latestAccess: DescribedEnvironment | null;

    /** Where the other two parts live, and how to follow them. */
    readonly slot: SlotProvider;
    readonly waiting: WaitingUpdate | null;
    readonly active: RunnableRevision | null;
    declined: DeclinedUpdate | null;

    /** What a view is given, from an agent or the user. */
    input: Record<string, unknown>;
    /**
     * What the user no longer wants to be asked about. Only they can change it, in the shell. Holds
     * nothing that doesn't count for the active version: it could count again for code they never saw.
     */
    unasked: readonly AskReason[];
    updatedAt: number;
}

/** A version of a unit to build from its source. */
export interface UnitVersion {
    manifest: UnitManifest;
    source: string;
    viewCheck?: Revision["view_check"];
    submittedBy?: Requester;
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

export interface PlanResult {
    manifest: UnitManifest;
    /** The types of all that its code can use. */
    declarations: string;
    requires_reapproval: boolean;
    escalation_reasons: string[];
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

/** Why new code waits for the user once they are no longer asked before each of these calls. */
const NEW_CODE_REASONS: ReadonlyArray<readonly [AskReason, string]> = [
    ["sensitive", "New code, and you aren't asked before private data is sent out"],
    ["always", "New code, and you aren't asked before something that always asks"],
];

export interface WycoGateOptions {
    registry?: CapabilityRegistry;
    approvals?: ApprovalBroker;
    validator?: SchemaValidator;
    audit?: AuditLog;
    store?: DiskUnitStore;
    deviceChoices?: DeviceChoices;
    /** Where to keep what the user decides about agents. Without it, that is gone after a restart. */
    agentChoicesFile?: string;
}

/** The updates that one decision covers, as they would be with what the user turned off. */
export interface Review {
    /** By unit ID, each after those that it uses. Empty if nothing waits. */
    updates: ReadonlyMap<string, WaitingUpdate>;
    /** The units as they are once the user allows these, and every other update that waits. */
    findUnit: FindUnit;
    /** Of exactly this, and of what its access means now. */
    digest: string;
}

/** What the user chose while they read about updates, by unit ID. */
export interface ReviewChoices {
    /** The optional parts that they turned off. Where it is missing, what was off stays off. */
    turnedOff?: Readonly<Record<string, readonly string[]>>;
    /** What they don't want to be asked about. Where it is missing, earlier choices end where the access changed. */
    unasked?: Readonly<Record<string, readonly AskReason[]>>;
}

/** What runs the units in the background for those that use them. */
export interface UnitRunner {
    /** Runs a unit for a caller, for as long as that listens. */
    run(unitId: string, input: unknown, caller?: Caller): Observable<unknown>;
    /** What a program sends while it runs for others, and null while it doesn't. Never starts it. */
    read(unitId: string): Observable<unknown>;
}

/** A unit as agents work on it, or null if it uses something that is not available. */
function latestVersion({ latest: { manifest }, latestAccess: access }: UnitRecord): RecordedUnit | null {
    return access && { manifest, access };
}

/** The draft of a unit that is planned. A plan that changes nothing leaves everything as it was. */
function draftFor(manifest: UnitManifest, existing: UnitRecord | undefined): UnitRecord["draft"] {
    if (existing && canonicalJson(existing.latest.manifest) === canonicalJson(manifest)) {
        return existing.draft;
    }
    return { ...existing?.latest, ...existing?.draft, manifest };
}

/**
 * The next small fix must not bring back what the user turned down. So a unit in use goes back to that, unless
 * the agent has planned something else since. A new unit has nothing else to go on from.
 *
 * If they said what they don't want, the agent goes on from its work without that. `unwanted` is null if they
 * didn't.
 */
function draftAfterDecline(
    { draft, active }: UnitRecord,
    { submitted: { manifest }, code }: RunnableRevision,
    unwanted: readonly string[] | null,
): UnitRecord["draft"] {
    const latest = draft ?? { manifest, source: code.source };
    if (unwanted) {
        return { ...latest, manifest: withoutUses(latest.manifest, unwanted) };
    }
    if (!active) {
        return latest;
    }
    return draft && canonicalJson(draft.manifest) !== canonicalJson(manifest) ? draft : null;
}

/** To build it again. What the user turned off belongs to it too. */
function versionOf({ submitted, code, view_check: viewCheck, submitted_by: submittedBy }: RunnableRevision): UnitVersion {
    return { manifest: submitted.manifest, source: code.source, viewCheck, submittedBy };
}

/** A saved version with what it asked for, where nothing is turned off. */
function runnable(revision: Revision, access: Environment): RunnableRevision {
    return { ...revision, access, submitted: { manifest: revision.manifest, access } };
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

/**
 * Keeps the units: what agents plan and submit, what the user allowed, and what each may use. Everything
 * that a unit may do is decided here once, with the user, and `calls` holds every call to it.
 */
export class WycoGate {
    readonly registry: CapabilityRegistry;
    readonly approvals: ApprovalBroker;
    readonly validator: SchemaValidator;
    readonly audit: AuditLog;
    /** What every call by a unit or an agent goes through. */
    readonly calls: CallGate;
    /** What agents may do without asking the user. */
    readonly agents: AgentPermissions;
    /** Agents switching programs on and off. */
    readonly switching: AgentSwitching;
    /** What units tell the user. */
    readonly inbox = new Inbox();
    readonly store?: DiskUnitStore;
    /** What the user decided about whose turn it is. */
    readonly deviceChoices: DeviceChoices;
    private readonly revisions?: RevisionStore;
    private readonly environments?: EnvironmentStore;
    private readonly slots = new Map<string, UnitSlot>();
    /** Where the access of a revision came from, by its ID. */
    private readonly grants = new Map<string, AccessGrant[]>();
    private readonly newSlots = new Subject<SlotProvider>();

    /** The slot of every unit: those known now, then each new one. */
    readonly slots$: Observable<SlotProvider> = defer(() =>
        this.newSlots.pipe(startWith(...this.slots.values())),
    );

    private readonly units = new Map<string, UnitRecord>();
    private readonly inputListeners = new Set<(ev: InputAppliedEvent) => void>();
    private runner: UnitRunner = {
        run: (unitId) => throwError(() => new Error(`Nothing runs "${unitId}"`)),
        read: () => of(null),
    };

    /** The version of a unit that is in use. */
    private readonly inUse = (id: string) => this.units.get(id)?.active ?? undefined;
    /** The same, once the user allows every update that waits. */
    private readonly proposed = (id: string) => this.units.get(id)?.waiting?.revision ?? this.inUse(id);
    /**
     * These two with all that they asked for. Others are built against that, so that the user can turn off a
     * part of one unit, or turn it on again, without stopping those that use it.
     */
    private readonly inUseWithAll: FindUnit = (id) => this.inUse(id)?.submitted;
    private readonly proposedWithAll: FindUnit = (id) => this.proposed(id)?.submitted;
    /** The same, as agents work on them. */
    private readonly drafted: FindUnit = (id) => {
        const unit = this.units.get(id);
        return (unit && latestVersion(unit)) ?? undefined;
    };

    /** The units as agents work on them. */
    private readonly drafts: OtherUnits = {
        find: (id) => {
            const unit = this.units.get(id);
            if (!unit) {
                return this.registry.get(id);
            }
            const version = latestVersion(unit);
            return version ? offeredBy(this.registry, id, version, this.drafted) : undefined;
        },
        findUnit: this.drafted,
        manifestOf: (id) => this.units.get(id)?.latest.manifest,
    };

    /** The units as they will be once the user allows every update that waits. */
    private readonly updates: OtherUnits = {
        find: (id) => {
            const update = this.units.get(id)?.waiting?.revision.submitted;
            return update ? offeredBy(this.registry, id, update, this.proposedWithAll) : this.registry.get(id);
        },
        findUnit: this.proposedWithAll,
        manifestOf: (id) => this.proposedWithAll(id)?.manifest,
    };

    constructor(opts: WycoGateOptions = {}) {
        this.registry = opts.registry ?? new CapabilityRegistry();
        this.approvals = opts.approvals ?? new ApprovalBroker();
        this.validator = opts.validator ?? new SchemaValidator();
        this.audit = opts.audit ?? new AuditLog();
        this.store = opts.store;
        this.deviceChoices = opts.deviceChoices ?? new DeviceChoices();
        this.revisions = opts.store && new RevisionStore(opts.store.rootDir);
        this.environments = opts.store && new EnvironmentStore(opts.store.rootDir);
        this.agents = new AgentPermissions(this, this.registry, opts.agentChoicesFile);
        this.calls = new CallGate(this, this.registry, this.approvals, this.validator, this.audit, this.agents);
        this.switching = new AgentSwitching(this, this.approvals, this.audit, this.agents);
        this.registry.connect(CORE, [this.inbox.offered]);
        this.registry.connect(UNITS, []);
        this.registry.changes$.subscribe((changed) => this.followSources(changed));
    }

    /** Sets what runs units in the background when others use them. */
    runUnitsWith(runner: UnitRunner): void {
        this.runner = runner;
    }

    /** Loads the units that were saved before wyco was started. */
    hydrateFromStore(): UnitRecord[] {
        if (!this.store) {
            return [];
        }
        this.deleteRemoved();
        const restored: UnitRecord[] = [];
        const updates: Array<[UnitRecord, RunnableRevision]> = [];

        for (const { id, unasked = [], ...item } of this.store.loadAll()) {
            const revisions = this.loadRevisions(id);
            if (!revisions) {
                continue;
            }

            const { active, waiting, declined, latest } = revisions;
            const isSubmitted = item.draft && latest && canonicalJson(item.draft) === canonicalJson(latest);
            const saved = item.draft && !isSubmitted ? item.draft : null;
            // What was submitted may not run any more. Then an agent can go on from its code
            const draft = saved ?? (active || waiting ? null : latest);
            if (!draft && !active && !waiting) {
                console.error(`wyco daemon could not load "${id}": it has neither a draft nor an update`);
                continue;
            }
            this.slotOf(id).publish({ active, waiting: null });
            const lifecycle = lifecycleAtStart(item.lifecycle, active !== null);
            const record = this.recordOf({ ...item, id, unasked, lifecycle, declined, draft, latestAccess: null });
            this.units.set(id, record);
            restored.push(record);
            if (waiting) {
                updates.push([record, waiting]);
            }
        }
        // Once all are there, because what counts for one can depend on the units that it uses
        for (const record of restored) {
            record.unasked = this.unaskedOf(record);
        }
        // Why one waits can depend on the units that use it
        for (const [{ id, active }, waiting] of updates) {
            const update = this.withWhatStaysOff(waiting, active);
            this.slotOf(id).publish({ active, waiting: this.waitingUpdate(id, active, update) });
        }

        this.resolveDrafts();
        this.offerUnits();
        return restored;
    }

    /**
     * What the user no longer wants to be asked about, without what the unit has no call for any more. A
     * run for one call goes by what they chose for the unit that it comes from.
     */
    unaskedOf({ active, unasked }: UnitRecord): AskReason[] {
        if (!active || runsPerCall(active.manifest)) {
            return [];
        }
        const reasons = new Set(this.callsInUse(active).flatMap((call) => call.reasons));
        return unasked.filter((reason) => reasons.has(reason));
    }

    /** What would be left of that if the user allows what they review, and chooses nothing else. */
    unaskedAfterUpdate({ id, active, unasked }: UnitRecord, { updates, findUnit }: Review): AskReason[] {
        const update = updates.get(id)?.revision;
        return update && active && !runsPerCall(update.manifest)
            ? stillUnasked(unasked, this.callsInUse(active), this.callsProposed(update, findUnit))
            : [];
    }

    /** What a unit couldn't do because nobody could be asked, as long as it would be blocked again. */
    blockedCallsOf({ id, active, slot, unasked }: UnitRecord): string[] {
        const blocked = slot.current && this.calls.blocked.of(id, slot.current.revisionId);
        if (!active || !blocked?.size) {
            return [];
        }
        const isAsked = ({ reasons }: UnitCall) => reasons.some((reason) => !unasked.includes(reason));
        const calls = this.callsInUse(active).filter((call) => blocked.has(call.use.id) && isAsked(call));
        return [...new Set(calls.map(({ use }) => use.id))];
    }

    /** All calls that can be made for a version of a unit, with the other units as they are. */
    callsInUse(unit: RecordedUnit): UnitCall[] {
        return callsOf(unit, this.registry, onlyPerCall(this.inUse));
    }

    /** The same, once the user allows every update that waits. A `Review` says how those would be. */
    callsProposed(unit: RecordedUnit, findUnit: FindUnit = this.proposed): UnitCall[] {
        return callsOf(unit, this.registry, onlyPerCall(findUnit));
    }

    /** What can change in the programs that a version of a unit may start, with the other units as they are. */
    startsInUse(unit: RecordedUnit): Map<string, CapabilityUse[]> {
        return changesByStart(unit, this.registry, this.inUse);
    }

    /** The same, once the user allows what they review. */
    startsProposed(unit: RecordedUnit, findUnit: FindUnit): Map<string, CapabilityUse[]> {
        return changesByStart(unit, this.registry, findUnit);
    }

    /** Takes over what the user wants to be asked about before the calls of a unit. */
    setUnasked(unitId: string, chosen: readonly AskReason[]): void {
        const record = this.mustGetUnit(unitId);
        const { active } = record;
        if (!active) {
            throw new ApprovalError("CONFLICT", "The unit has to be allowed first");
        }

        const unasked = this.unaskedOf({ ...record, unasked: chosen });
        const updatedAt = Date.now();
        // Before it counts, so that no call goes unasked that a restart would ask about again
        this.persistUnit({ ...record, unasked, updatedAt });
        this.audit.record({
            ...USER,
            purpose: active.manifest.purpose,
            action: `set_questions:${unitId}`,
            outcome: "granted",
            trace: this.activeTrace(unitId),
            details: { unasked },
        });
        record.unasked = unasked;
        record.updatedAt = updatedAt;
    }

    /** Turns off exactly these optional parts of the version in use, and every other one on. */
    setTurnedOff(unitId: string, turnedOff: readonly string[]): void {
        const record = this.mustGetUnit(unitId);
        const { active, slot } = record;
        if (!active) {
            throw new ApprovalError("CONFLICT", "The unit has to be allowed first");
        }
        refuseNeeded(active, turnedOff);

        const next = turnOff(active, turnedOff);
        const turnedOn = turnedOffIn(active).filter((id) => !turnedOff.includes(id));
        const changed = changesAtSource(next, this.registry).filter((reason) => !slot.pausedBy.includes(reason));
        if (turnedOn.length > 0 && changed.length > 0) {
            const message = `That changed since the app was made, so its agent has to update the app first: ${changed.join(". ")}`;
            throw new ApprovalError("CONFLICT", message);
        }

        const unasked =
            turnedOn.length > 0
                ? stillUnasked(record.unasked, this.callsInUse(active), this.callsInUse(next))
                : record.unasked;
        const kept = this.grantsOf(unitId, active).filter(({ capability_id: id }) => Object.hasOwn(next.manifest.uses, id));
        const now = Date.now();
        const grants = [...kept, ...turnedOn.map((id) => ({ capability_id: id, ...refTo(active), turned_on_at: now }))];

        // All that asks has to be in place before more is allowed
        this.askUsersAgain(unitId, next);
        record.unasked = this.unaskedOf({ ...record, active: next, unasked });
        record.updatedAt = now;
        this.persistUnit(record);
        this.revisions?.setTurnedOff(unitId, turnedOff, grants);
        this.grants.set(active.id, grants);

        const update = slot.proposed?.revision;
        const waiting = update ? this.waitingUpdate(unitId, next, this.withWhatStaysOff(update, next)) : null;
        this.slotOf(unitId).publish({ active: next, waiting });
        this.offerUnits();
        this.audit.record({
            ...USER,
            purpose: active.manifest.purpose,
            action: `turn_off:${unitId}`,
            outcome: "granted",
            trace: this.traceOf(unitId, active),
            details: { turned_off: turnedOffIn(next) },
        });
    }

    /** What the calls of a unit go by now, by capability ID. */
    accessInForce(unit: RecordedUnit): Map<string, CapabilityUse> {
        return accessInForce(unit, this.registry);
    }

    /**
     * The version of a unit to build again and offer to the user, or null if there is nothing to
     * offer: the update they were to decide on, or else what ran before, if a change in a source keeps
     * them from it. Not if they have already turned down the same access.
     */
    versionToRenew(unitId: string): UnitVersion | null {
        const { active, declined, slot } = this.mustGetUnit(unitId);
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
        const version = isStopped ? versionOf(active) : null;
        if (!version || !declined) {
            return version;
        }
        const access = environmentToSave(resolveEnvironment(version.manifest, this.updates.find));
        return environmentId(access) === declined.environment ? null : version;
    }

    /**
     * The manifest to show for a unit: the one waiting for a decision, or else the one in force. Without what
     * the user turned off.
     */
    shownManifest(record: UnitRecord): UnitManifest {
        const shown = record.waiting?.revision ?? record.active;
        return shown?.manifest ?? record.latest.manifest;
    }

    /**
     * The updates that one click covers, each after those that it uses: this one, those that it uses,
     * and those that use it. None could be of use, or go on, without the others.
     */
    updatesWith(unitId: string): string[] {
        const waiting = this.listUnits().flatMap(({ id, waiting: update }) =>
            update ? [[id, update.revision.submitted.manifest] as const] : [],
        );
        return connectedTo(unitId, new Map(waiting));
    }

    /**
     * The updates that one decision about a unit covers, with exactly these parts turned off. Where nothing is
     * said about a unit, what was off stays off.
     */
    reviewOf(unitId: string, turnedOff: NonNullable<ReviewChoices["turnedOff"]> = {}): Review {
        const updates = new Map(
            this.updatesWith(unitId).map((id): [string, WaitingUpdate] => {
                const waiting = this.mustGetUnit(id).waiting!;
                if (!Object.hasOwn(turnedOff, id)) {
                    return [id, waiting];
                }
                refuseNeeded(waiting.revision, turnedOff[id]);
                const { active } = this.mustGetUnit(id);
                return [id, this.waitingUpdate(id, active, turnOff(waiting.revision, turnedOff[id]))];
            }),
        );
        const findUnit: FindUnit = (id) => updates.get(id)?.revision ?? this.proposed(id);

        const shown = (updates.size > 0 ? [...updates.keys()] : [unitId]).map((id) => {
            const record = this.mustGetUnit(id);
            const revision = updates.get(id)?.revision;
            const access = revision && [
                this.callsProposed(revision, findUnit),
                [...this.startsProposed(revision, findUnit)],
            ];
            const manifest = revision?.manifest ?? this.shownManifest(record);
            return [id, revision?.id ?? null, manifest, access ?? [], record.input];
        });
        const digest = crypto.createHash("sha256").update(JSON.stringify(shown)).digest("hex");
        return { updates, findUnit, digest };
    }

    onInputApplied(listener: (ev: InputAppliedEvent) => void): () => void {
        this.inputListeners.add(listener);
        return () => {
            this.inputListeners.delete(listener);
        };
    }

    /** Changes the draft of a unit, or begins one with the latest version. */
    changeDraft(unitId: string, changes: Partial<Draft>): void {
        const record = this.mustGetUnit(unitId);
        record.draft = { ...record.latest, ...record.draft, ...changes };
        record.updatedAt = Date.now();
        this.persistUnit(record);
    }

    /** Ends the draft that was submitted, unless the agent has changed it since. */
    endDraft(unitId: string, submitted: Readonly<Draft>): void {
        const record = this.mustGetUnit(unitId);
        if (record.draft === submitted) {
            record.draft = null;
            this.persistUnit(record);
        }
    }

    /** What the latest version of a unit may use, together with the drafts of others. Throws a `UnitError`. */
    draftedEnvironment(unitId: string): DescribedEnvironment {
        const { manifest } = this.mustGetUnit(unitId).latest;
        const { environments } = new UnitSet(this.registry, this.drafts, new Map([[unitId, manifest]]));
        return environments.get(unitId)!;
    }

    /** The drafts that belong to the one of this unit, because one uses the other. Each after those that it uses. */
    draftsWith(unitId: string): string[] {
        const drafts = this.listUnits().filter(({ draft }) => draft);
        return connectedTo(unitId, new Map(drafts.map(({ id, latest: { manifest } }) => [id, manifest])));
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

    activeTrace(unitId: string, capabilityId?: string) {
        const active = this.units.get(unitId)?.active;
        return active ? this.traceOf(unitId, active, capabilityId) : undefined;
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
                ...(grant?.turned_on_at === undefined ? {} : { turned_on_at: grant.turned_on_at }),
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

    mustGetUnit(unitId: string): UnitRecord {
        const record = this.units.get(unitId);
        if (!record) {
            throw new Error(`Unit "${unitId}" not found`);
        }
        return record;
    }

    /**
     * Gives a view another input.
     * - Without asking, if it can only change what the view shows.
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
        if (!check.ok) {
            return check.error;
        }

        if (by.actor !== "user" && this.inputAsks(check.record)) {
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

    /** Short listing for agents: enough to pick a unit, without its whole manifest or runtime state. */
    listUnitsForAgent() {
        return this.listUnits().map((record) => {
            const submitted = (record.waiting?.revision ?? record.active)?.submitted ?? record.latest;
            const { purpose, runs, uses, input, output } = submitted.manifest;
            return {
                id: record.id,
                purpose,
                runs,
                lifecycle: this.lifecycleForAgents(record),
                uses: Object.fromEntries(Object.entries(uses).map(([id, { tier }]) => [id, tier])),
                ...(input ? { input: structuredClone(input) } : {}),
                ...(output ? { output: structuredClone(output) } : {}),
                // The listed access is only proposed until the user approves it
                ...(record.waiting ? { awaiting_approval: true } : {}),
                ...(record.draft ? { draft: true } : {}),
                ...this.choicesForAgents(record),
                ...(record.declined ? { last_update_declined: true } : {}),
                ...(record.slot.pausedBy.length > 0 ? { paused_by: record.slot.pausedBy } : {}),
            };
        });
    }

    /**
     * All that an agent needs to go on with a unit, also one that another agent made: its latest manifest and
     * source, declarations, and the input that an agent or the user gave it. Never what it read, nor what it
     * wrote to its log.
     */
    getUnitForRecall(unitId: string) {
        const record = this.units.get(unitId);
        if (!record) {
            return undefined;
        }
        const { draft, latest, latestAccess, input } = record;
        const submitted = (record.slot.proposed?.revision ?? record.active)?.code.source;
        return {
            id: record.id,
            lifecycle: this.lifecycleForAgents(record),
            approved: record.active !== null,
            last_update_declined: record.declined !== null,
            ...this.choicesForAgents(record),
            /** What its sources say now that the user never agreed to. It is paused if there is any. */
            paused_by: record.slot.pausedBy,
            input_asks: this.inputAsks(record),
            manifest: structuredClone(latest.manifest),
            source: latest.source,
            ...(draft ? { draft: true } : {}),
            ...(draft && submitted !== undefined && submitted !== draft.source ? { submitted_source: submitted } : {}),
            input: structuredClone(input),
            declarations: latestAccess && generateDeclarations(latestAccess),
            updated_at: record.updatedAt,
        };
    }

    getUnit(unitId: string): UnitRecord | undefined {
        return this.units.get(unitId);
    }

    listUnits(): UnitRecord[] {
        return [...this.units.values()];
    }

    /** Takes over plans for one or more units, by ID. Only drafts change: what runs, and what waits, stays. */
    planUnits(plan: unknown): Record<string, PlanResult> {
        const units = readPlan(plan);
        const manifests = new Map<string, UnitManifest>();
        for (const [id, raw] of Object.entries(units)) {
            const idProblem = unitIdProblem(id, [...this.units.keys(), ...Object.keys(units)]);
            if (idProblem) {
                throw new Error(idProblem);
            }
            try {
                const manifest = readManifest(raw, this.registry.get);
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
            const planned = { manifest, access: environmentToSave(environment) };
            const reasons = active
                ? this.reasonsBetween(active, withoutAccess(planned, staysOff(turnedOffIn(active), manifest)))
                : [];
            const record = this.recordOf({
                id,
                lifecycle: existing?.lifecycle ?? "planned",
                draft: draftFor(manifest, existing),
                latestAccess: environment,
                declined: existing?.declined ?? null,
                input: existing?.input ?? {},
                unasked: existing?.unasked ?? [],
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
     * Activates the waiting update, with the others that belong to it. Pass the digest of the review that the
     * user was shown, so that an update swapped in between display and click is rejected.
     */
    approveUnit(unitId: string, expectedDigest?: string, { turnedOff, unasked: chosen = {} }: ReviewChoices = {}): DecisionRecord[] {
        const review = this.reviewToDecide(unitId, expectedDigest, turnedOff);
        // An update that kept them from using each other may be gone since they were made
        const manifestOf = (id: string) => review.updates.get(id)?.revision.submitted.manifest ?? this.inUseWithAll(id)?.manifest;
        refuseCircles(review.updates.keys(), (id) => Object.keys(manifestOf(id)?.uses ?? {}));

        return [...review.updates].map(([id, { revision }]) => {
            const record = this.mustGetUnit(id);
            const unasked = Object.hasOwn(chosen, id) ? chosen[id] : this.unaskedAfterUpdate(record, review);
            this.activate(record, revision, "user", unasked);
            const turnedOffNow = turnedOffIn(revision);
            return this.audit.record({
                ...USER,
                purpose: revision.manifest.purpose,
                action: "approve_manifest",
                outcome: "granted",
                requested_by: revision.submitted_by,
                trace: this.traceOf(record.id, revision),
                details: {
                    uses: Object.entries(revision.manifest.uses).map(([id, { tier }]) => `${id}@${tier}`),
                    ...(turnedOffNow.length > 0 ? { turned_off: turnedOffNow } : {}),
                    ...(record.unasked.length > 0 ? { unasked: record.unasked } : {}),
                },
            });
        });
    }

    /**
     * Turns down the waiting update, with the others that belong to it, and leaves what runs as it is.
     * The saved revisions stay in the lists of updates. Takes the digest the user was shown, like
     * `approveUnit`, and what they said they don't want, by unit ID.
     */
    declineUpdate(
        unitId: string,
        expectedDigest?: string,
        unwanted: Readonly<Record<string, readonly string[]>> = {},
    ): DecisionRecord[] {
        const { updates } = this.reviewToDecide(unitId, expectedDigest);
        const unwantedOf = (id: string, { submitted }: RunnableRevision) =>
            Object.keys(submitted.manifest.uses).filter((used) => Object.hasOwn(unwanted, id) && unwanted[id].includes(used));
        // What they said about one of them is also why they turned down the others
        const isSaid = [...updates].some(([id, { revision }]) => unwantedOf(id, revision).length > 0);

        const declined = [...updates].map(([id, { revision }]) => {
            const record = this.mustGetUnit(id);
            const unwantedHere = unwantedOf(id, revision);
            this.revisions?.decline(id, revision.id, unwantedHere);
            record.declined = { environment: environmentId(revision.submitted.access), unwanted: unwantedHere };
            record.draft = draftAfterDecline(record, revision, isSaid ? unwantedHere : null);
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
                ...(unwantedHere.length > 0 ? { details: { unwanted: unwantedHere } } : {}),
            });
        });
        this.resolveDrafts();
        return declined;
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
        this.calls.forgetErrorsOf(unitId);
        this.deviceChoices.forget(unitId);
        this.agents.forget(unitId);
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

        const decisions = revisions.installation(unitId)?.decisions ?? {};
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
                changes:
                    revision && parent && this.changesBetween(parent, decisions[parent.id]?.turned_off ?? [], revision),
            };
        });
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

        return req.kind === "switch" ? this.switching.runAllowed(req) : this.calls.runAllowed(req);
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
            const offer = offeredBy(this.registry, id, active.submitted, this.inUseWithAll);
            if (!offer) {
                return [];
            }
            const { descriptor } = offer;
            const program = offer.program && { ...offer.program, read: () => this.runner.read(id) };
            const invoker: CapabilityInvoker = (input, caller) => this.runner.run(id, input, caller);
            return [{ descriptor, declared: descriptor, invoker, program }];
        });
        this.registry.replace(UNITS, offered);
    }

    private resolveDrafts(): void {
        const usesOf = (id: string) => Object.keys(this.drafts.manifestOf(id)?.uses ?? {});
        for (const id of usedFirst(this.units.keys(), usesOf)) {
            const unit = this.mustGetUnit(id);
            try {
                unit.latestAccess = resolveEnvironment(unit.latest.manifest, this.drafts.find);
            } catch {
                // It can still be read and updated
                unit.latestAccess = null;
            }
        }
    }

    /**
     * A unit's saved revisions. Returns null when they are damaged: running a different version than
     * the user approved would be worse than not running.
     */
    private loadRevisions(
        unitId: string,
    ): (Pick<UnitRecord, "active" | "declined"> & { waiting: RunnableRevision | null; latest: Draft | null }) | null {
        const { revisions } = this;
        if (!revisions) {
            return null;
        }

        try {
            const saved = revisions.active(unitId);
            const proposed = revisions.waiting(unitId);
            const listings = revisions.list(unitId);
            const [latest] = listings;
            const submitted = proposed ?? saved;
            const { access_from: grants, turned_off: turnedOff = [] } =
                listings.find(({ status }) => status === "active")?.decision ?? {};
            if (saved && grants) {
                this.grants.set(saved.id, grants);
            }
            const active = saved && this.runnableOrNull(saved);
            return {
                active: active && turnOff(active, turnedOff),
                waiting: proposed && this.runnableOrNull(proposed),
                declined:
                    latest?.status === "declined"
                        ? { environment: this.todaysId(latest), unwanted: latest.decision?.unwanted ?? [] }
                        : null,
                latest: submitted && { manifest: submitted.manifest, source: submitted.code.source },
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
        return runnable(revision, access);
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
    private savedAccess({ environment }: Pick<Revision, "environment">): Environment | RevisionError {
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

    /** The ID that a saved environment has in the format of today. */
    private todaysId(revision: Pick<Revision, "environment">): string {
        const access = this.savedAccess(revision);
        return access instanceof RevisionError ? revision.environment : environmentId(access);
    }

    /** An update as it follows a version in use: what the user turned off there stays off, where it can. */
    private withWhatStaysOff(update: RunnableRevision, active: RunnableRevision | null): RunnableRevision {
        return turnOff(update, active ? staysOff(turnedOffIn(active), update.submitted.manifest) : []);
    }

    /** Works out the reasons each time, so a restart cannot hide one from the user. */
    private waitingUpdate(unitId: string, active: RunnableRevision | null, revision: RunnableRevision): WaitingUpdate {
        if (!active) {
            return { revision, reasons: [] };
        }

        const reasons = this.reasonsBetween(active, revision);
        if (active.code.source !== revision.code.source) {
            // Without a question before each call, the code alone decides what is sent or deleted
            const unasked = this.unaskedAround(unitId);
            reasons.push(...NEW_CODE_REASONS.filter(([reason]) => unasked.has(reason)).map(([, text]) => text));
        }
        return { revision, reasons };
    }

    /**
     * What a unit does without asking, or one that it gives values to. Its code has a part in both.
     */
    private unaskedAround(unitId: string): Set<AskReason> {
        const users = this.listUnits().filter(
            ({ active }) => active && Object.hasOwn(active.manifest.uses, unitId),
        );
        return new Set([
            ...this.unaskedOf(this.mustGetUnit(unitId)),
            ...users.flatMap(({ id }) => [...this.unaskedAround(id)]),
        ]);
    }

    /** Asks again about what other units do through this one, where its new version changes that. */
    private askUsersAgain(unitId: string, revision: RunnableRevision): void {
        const afterwards = onlyPerCall((id) => (id === unitId ? revision : this.inUse(id)));
        for (const user of this.units.values()) {
            const { id, active, unasked } = user;
            if (id === unitId || !active || unasked.length === 0) {
                continue;
            }
            const left = stillUnasked(
                unasked,
                this.callsInUse(active),
                callsOf(active, this.registry, afterwards),
            );
            if (left.length < unasked.length) {
                user.unasked = left;
                this.persistUnit(user);
            }
        }
    }

    /**
     * Whether it runs, or stopped because of an error, unless it can read private data: with code from an
     * agent, it could tell that agent something in this way.
     */
    private lifecycleForAgents({ lifecycle, active }: UnitRecord): UnitLifecycle {
        const isPrivate = active && readableBy(this.accessInForce(active).values()).has("sensitive");
        return isPrivate ? "approved" : lifecycle;
    }

    /** Why the user has to decide on a change from one version of a unit to another. */
    private reasonsBetween(before: RecordedUnit, after: RecordedUnit): string[] {
        return escalationReasons(this.comparable(before), this.comparable(after));
    }

    private comparable(unit: RecordedUnit): ComparedUnit {
        return { manifest: unit.manifest, access: approvedAccess(unit, this.registry) };
    }

    /**
     * Whether a unit could do something with what an agent gives it that the agent may not do itself. It
     * goes by the version that runs, and by one that is proposed. So planning one that uses nothing doesn't
     * open the one that still runs.
     */
    private inputAsks(record: UnitRecord): boolean {
        const { active, waiting } = record;
        const latest = latestVersion(record);
        const calls = [
            ...(active ? this.callsInUse(active) : []),
            ...(waiting ? this.callsProposed(waiting.revision) : []),
            ...(latest ? callsOf(latest, this.registry, onlyPerCall(this.drafted)) : []),
        ];
        // Nothing is known about one that uses something which is not connected
        return !latest || !this.agents.mayDoAll(calls.map(({ use }) => use));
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
        const revision = this.withWhatStaysOff(this.saveRevision(record, update, access), parent);
        const waiting = this.waitingUpdate(unitId, parent, revision);
        record.declined = null;

        // Its code was built for what that one is going to be
        const usesWaiting = Object.keys(revision.submitted.manifest.uses).some((id) => this.units.get(id)?.waiting);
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
            return runnable(this.revisions.propose(record.id, proposal), access);
        }

        const { slot } = record;
        const manifest = structuredClone(proposal.manifest);
        return {
            id: `rev_${crypto.randomUUID()}`,
            installation_id: "inst_unsaved",
            number: Math.max(slot.active?.number ?? 0, slot.waiting?.revision.number ?? 0) + 1,
            parent_id: proposal.parentId,
            manifest,
            code: structuredClone(proposal.code),
            access,
            submitted: { manifest, access },
            view_check: proposal.viewCheck,
            submitted_by: proposal.submittedBy,
        };
    }

    /** The only place that changes what runs. */
    private activate(
        record: UnitRecord,
        revision: RunnableRevision,
        by: RevisionDecision["by"],
        unasked = record.unasked,
    ): void {
        // They depend on what the user turned off, which they can choose until now
        this.grants.delete(revision.id);
        const grants = this.grantsOf(record.id, revision);
        try {
            // First, because this fails if the saved revision was damaged or replaced
            this.revisions?.activate(record.id, revision.id, by, grants, turnedOffIn(revision));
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

        // Before the new version is in use, so that no call goes unasked that the user knows nothing of
        this.askUsersAgain(record.id, revision);
        if (record.lifecycle !== "running") {
            record.lifecycle = "approved";
        }
        record.unasked = this.unaskedOf({ ...record, active: revision, unasked });
        record.updatedAt = Date.now();
        this.persistUnit(record);

        this.slotOf(record.id).publish({ active: revision, waiting: null });
        this.offerUnits();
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
            this.withdrawQuestionsOn(slot);
            this.newSlots.next(slot);
        }
        return slot;
    }

    /**
     * The user is asked about an agent's input for the version of a unit that they know, and not for one
     * that takes its place. The same goes for switching it. A call of a unit can also reach any other unit.
     */
    private withdrawQuestionsOn(slot: UnitSlot): void {
        const isOver = ({ kind, status, target }: { kind: ApprovalKind; status: ApprovalStatus; target: string }) =>
            kind === "input" || kind === "switch"
                ? target === slot.unitId
                : kind === "agent_call" && status === "awaiting_confirmation" && this.units.has(target);

        slot.current$.pipe(pairwise()).subscribe(([before]) => {
            // Before there was a view, it could only be meant for the first one
            if (before) {
                this.approvals.withdraw(isOver);
            }
        });
    }

    private recordOf(rest: Omit<UnitRecord, "slot" | "active" | "waiting" | "latest">): UnitRecord {
        const slot = this.slotOf(rest.id);
        return {
            ...rest,
            slot,
            get latest() {
                if (this.draft) {
                    return this.draft;
                }
                // Without a draft, there is always something that was submitted
                const { submitted, code } = (slot.proposed?.revision ?? slot.active)!;
                return { manifest: submitted.manifest, source: code.source };
            },
            get active() {
                return slot.active;
            },
            get waiting() {
                return slot.waiting;
            },
        };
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
        if (!record) {
            return fail("UNIT_NOT_FOUND", `Unit "${unitId}" not found`);
        }

        // An update that is not running yet must not decide which values the running view accepts
        const manifest = record.active?.manifest ?? this.shownManifest(record);
        if (manifest.runs !== "screen") {
            return fail("NO_VIEW", `"${unitId}" does not run on the screen`);
        }

        if (manifest.input) {
            const res = this.validator.validate(manifest.input, input);
            if (!res.ok) {
                return fail("INVALID_INPUT", res.errors.join("; "));
            }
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
        });
        for (const cb of this.inputListeners) {
            cb({ unit_id: record.id, input: structuredClone(input), open });
        }
        return { status: "ok", input: structuredClone(input) };
    }

    private persistUnit({ id, lifecycle, draft, input, unasked, updatedAt }: UnitRecord): void {
        const saved = { id, lifecycle, ...(draft ? { draft } : {}), input, updatedAt };
        this.store?.saveUnit(unasked.length > 0 ? { ...saved, unasked: [...unasked] } : saved);
    }

    private deleteRemoved(): void {
        try {
            this.store?.deleteRemoved();
        } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            console.error(`wyco daemon could not delete all files of a removed unit: ${reason}`);
        }
    }

    private reviewToDecide(
        unitId: string,
        expectedDigest: string | undefined,
        turnedOff?: ReviewChoices["turnedOff"],
    ): Review {
        const review = this.reviewOf(unitId, turnedOff);
        if (expectedDigest !== undefined && expectedDigest !== review.digest) {
            throw new ApprovalError("CONFLICT", "The unit changed since it was displayed");
        }
        if (review.updates.size === 0) {
            throw new ApprovalError("CONFLICT", "The unit has no finished update to decide on");
        }
        return review;
    }

    /** What an agent hears of the user's decisions about single parts, so that it can go on without them. */
    private choicesForAgents({ active, declined }: UnitRecord): { turned_off?: string[]; unwanted?: readonly string[] } {
        const turnedOff = active ? turnedOffIn(active) : [];
        return {
            ...(turnedOff.length > 0 ? { turned_off: turnedOff } : {}),
            ...(declined && declined.unwanted.length > 0 ? { unwanted: declined.unwanted } : {}),
        };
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

    /**
     * `turnedOff` is what the user had turned off of the earlier one. Null if there is no record of what one of
     * them may use.
     */
    private changesBetween(before: Revision, turnedOff: readonly string[], after: Revision): RevisionChanges | null {
        const [was, is] = [this.savedAccess(before), this.savedAccess(after)];
        if (was instanceof RevisionError || is instanceof RevisionError) {
            return null;
        }

        const inUse = turnOff(runnable(before, was), turnedOff);
        return {
            reasons: this.reasonsBetween(inUse, this.withWhatStaysOff(runnable(after, is), inUse)),
            removed: Object.keys(before.manifest.uses).filter((id) => !(id in after.manifest.uses)),
            code: before.code.source !== after.code.source,
        };
    }
}
