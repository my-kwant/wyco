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
import { UnitError, UnitSet, offeredBy, refuseCircles, usedFirst, type OtherUnits } from "./unit-set.js";
import { SchemaValidator } from "./validator.js";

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
    /** Newer code, if wyco refused it. Edits go on from it. Nothing else does, so it isn't saved. */
    refused?: string;

    /** Where the other two parts live, and how to follow them. */
    readonly slot: SlotProvider;
    readonly waiting: WaitingUpdate | null;
    readonly active: RunnableRevision | null;
    /** The environment of the latest update, if the user turned it down. */
    declined: string | null;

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

/** What runs the units in the background for those that use them. */
export interface UnitRunner {
    /** Runs a unit for a caller, for as long as that listens. */
    run(unitId: string, input: unknown, caller?: Caller): Observable<unknown>;
    /** What a program sends while it runs for others, and null while it doesn't. Never starts it. */
    read(unitId: string): Observable<unknown>;
}

/** A unit as agents plan it, or null if it uses something that is not available. */
function plannedVersion({ plannedManifest: manifest, plannedAccess: access }: UnitRecord): RecordedUnit | null {
    return access && { manifest, access };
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
    private readonly inUse: FindUnit = (id) => this.units.get(id)?.active ?? undefined;
    /** The same, once the user allows every update that waits. */
    private readonly proposed: FindUnit = (id) => this.units.get(id)?.waiting?.revision ?? this.inUse(id);
    /** The same, as agents plan them. */
    private readonly planned: FindUnit = (id) => {
        const unit = this.units.get(id);
        return (unit && plannedVersion(unit)) ?? undefined;
    };

    /** The units as agents work on them. */
    private readonly drafts: OtherUnits = {
        find: (id) => {
            const unit = this.units.get(id);
            if (!unit) {
                return this.registry.get(id);
            }
            const version = plannedVersion(unit);
            return version ? offeredBy(this.registry, id, version, this.planned) : undefined;
        },
        findUnit: this.planned,
        manifestOf: (id) => this.units.get(id)?.plannedManifest,
    };

    /** The units as they will be once the user allows every update that waits. */
    private readonly updates: OtherUnits = {
        find: (id) => {
            const update = this.units.get(id)?.waiting?.revision;
            return update ? offeredBy(this.registry, id, update, this.proposed) : this.registry.get(id);
        },
        findUnit: this.proposed,
        manifestOf: (id) => this.proposed(id)?.manifest,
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

            const { active, waiting, declined } = revisions;
            this.slotOf(id).publish({ active, waiting: null });
            const lifecycle = lifecycleAtStart(item.lifecycle, active !== null);
            const saved = { ...item, id, unasked, lifecycle, declined };
            const record = this.recordOf({ ...saved, plannedAccess: null });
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
            this.slotOf(id).publish({ active, waiting: this.waitingUpdate(id, waiting) });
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

    /** What would be left of that if the user allows the update that waits, and chooses nothing else. */
    unaskedAfterUpdate({ active, unasked, waiting }: UnitRecord): AskReason[] {
        return waiting && active && !runsPerCall(waiting.revision.manifest)
            ? stillUnasked(unasked, this.callsInUse(active), this.callsProposed(waiting.revision))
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

    /** The same, once the user allows every update that waits. */
    callsProposed(unit: RecordedUnit): UnitCall[] {
        return callsOf(unit, this.registry, onlyPerCall(this.proposed));
    }

    /** What can change in the programs that a version of a unit may start, with the other units as they are. */
    startsInUse(unit: RecordedUnit): Map<string, CapabilityUse[]> {
        return changesByStart(unit, this.registry, this.inUse);
    }

    /** The same, once the user allows every update that waits. */
    startsProposed(unit: RecordedUnit): Map<string, CapabilityUse[]> {
        return changesByStart(unit, this.registry, this.proposed);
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
        return environmentId(access) === declined ? null : version;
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
            const access = revision && [this.callsProposed(revision), [...this.startsProposed(revision)]];
            return [unitId, revision?.id ?? null, this.shownManifest(record), access ?? [], record.input];
        });
        return crypto.createHash("sha256").update(JSON.stringify(shown)).digest("hex");
    }

    onInputApplied(listener: (ev: InputAppliedEvent) => void): () => void {
        this.inputListeners.add(listener);
        return () => {
            this.inputListeners.delete(listener);
        };
    }

    /** Keeps the agent's source in the draft. Nothing that runs reads it. */
    saveDraft(unitId: string, source: string): void {
        const record = this.mustGetUnit(unitId);
        record.source = source;
        record.refused = undefined;
        record.updatedAt = Date.now();
        this.persistUnit(record);
    }

    /** Keeps code that doesn't work yet beside the draft that does, so that the agent can fix it. */
    keepRefused(unitId: string, source: string): void {
        this.mustGetUnit(unitId).refused = source;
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
            const { purpose, runs, uses, input, output } = this.shownManifest(record);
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
        if (!record) {
            return undefined;
        }
        const { plannedManifest: manifest, plannedAccess, source, refused, input } = record;
        return {
            id: record.id,
            lifecycle: this.lifecycleForAgents(record),
            approved: record.active !== null,
            last_update_declined: record.declined !== null,
            /** What its sources say now that the user never agreed to. It is paused if there is any. */
            paused_by: record.slot.pausedBy,
            input_asks: this.inputAsks(record),
            manifest: structuredClone(manifest),
            source: refused ?? source,
            ...(refused === undefined ? {} : { refused: true, accepted_source: source ?? null }),
            input: structuredClone(input),
            declarations: plannedAccess && generateDeclarations(plannedAccess),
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
            const reasons = active
                ? this.reasonsBetween(active, { manifest, access: environmentToSave(environment) })
                : [];
            const record = this.recordOf({
                id,
                lifecycle: existing?.lifecycle ?? "planned",
                plannedManifest: manifest,
                plannedAccess: environment,
                source: existing?.source,
                refused: existing?.refused,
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
     * Activates the waiting update, with the others that belong to it. Pass the digest the user was
     * shown so an update swapped in between display and click is rejected. `chosen` is what they don't
     * want to be asked about, by unit ID. Without it, earlier choices end where the access changed.
     */
    approveUnit(
        unitId: string,
        expectedDigest?: string,
        chosen: Readonly<Record<string, readonly AskReason[]>> = {},
    ): DecisionRecord[] {
        const updates = this.updatesToDecide(unitId, expectedDigest);
        // An update that kept them from using each other may be gone since they were made
        const manifests = new Map(updates.map(([{ id }, { manifest }]) => [id, manifest]));
        const usesOf = (id: string) =>
            Object.keys((manifests.get(id) ?? this.units.get(id)?.active?.manifest)?.uses ?? {});
        refuseCircles(manifests.keys(), usesOf);

        return updates.map(([record, revision]) => {
            const unasked = Object.hasOwn(chosen, record.id)
                ? chosen[record.id]
                : this.unaskedAfterUpdate(record);
            this.activate(record, revision, "user", unasked);
            return this.audit.record({
                ...USER,
                purpose: revision.manifest.purpose,
                action: "approve_manifest",
                outcome: "granted",
                requested_by: revision.submitted_by,
                trace: this.traceOf(record.id, revision),
                details: {
                    uses: Object.entries(revision.manifest.uses).map(([id, { tier }]) => `${id}@${tier}`),
                    ...(record.unasked.length > 0 ? { unasked: record.unasked } : {}),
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
            const offer = offeredBy(this.registry, id, active, this.inUse);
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
                unit.plannedAccess = resolveEnvironment(unit.plannedManifest, this.drafts.find);
            } catch {
                // It can still be read and updated
                unit.plannedAccess = null;
            }
        }
    }

    /**
     * A unit's saved revisions. Returns null when they are damaged: running a different version than
     * the user approved would be worse than not running.
     */
    private loadRevisions(
        unitId: string,
    ): (Pick<UnitRecord, "active" | "declined"> & { waiting: RunnableRevision | null }) | null {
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
                declined: latest?.status === "declined" ? this.todaysId(latest) : null,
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

    /** Works out the reasons each time, so a restart cannot hide one from the user. */
    private waitingUpdate(unitId: string, revision: RunnableRevision): WaitingUpdate {
        const { active } = this.mustGetUnit(unitId);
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
        const planned = plannedVersion(record);
        const calls = [
            ...(active ? this.callsInUse(active) : []),
            ...(waiting ? this.callsProposed(waiting.revision) : []),
            ...(planned ? callsOf(planned, this.registry, onlyPerCall(this.planned)) : []),
        ];
        // Nothing is known about a plan that uses something which is not connected
        return !planned || !this.agents.mayDoAll(calls.map(({ use }) => use));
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
        const waiting = this.waitingUpdate(unitId, revision);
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
            return { ...this.revisions.propose(record.id, proposal), access };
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
        unasked = record.unasked,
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

    private persistUnit(record: Omit<UnitRecord, "slot" | "active" | "waiting">): void {
        const { id, lifecycle, plannedManifest, source, input, unasked, updatedAt } = record;
        const saved = { id, lifecycle, plannedManifest, source, input, updatedAt };
        this.store?.saveUnit(unasked.length > 0 ? { ...saved, unasked: [...unasked] } : saved);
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
        record.refused = undefined;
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
}
