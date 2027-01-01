import crypto from "node:crypto";
import { BehaviorSubject, distinctUntilChanged, map, type Observable } from "rxjs";
import type { RecordedUnit } from "../gate/access.js";
import type { CapabilityUse, Environment } from "../gate/environments.js";
import { canonicalJson, type Revision } from "./revisions.js";

/**
 * The parts of a revision needed to run it. `manifest` and `access` are without what the user turned off, so
 * that everything which goes by them goes by that too.
 */
export interface RunnableRevision
    extends Pick<
        Revision,
        "id" | "installation_id" | "number" | "parent_id" | "submitted_by" | "manifest" | "code" | "view_check"
    > {
    access: Environment;
    /** The same two as they were submitted and saved, with all that it asked for. */
    submitted: RecordedUnit;
}

export interface WaitingUpdate {
    revision: RunnableRevision;
    /** How it widens access compared with the active revision. */
    reasons: string[];
}

/** What there is to run. */
export interface CurrentVersion {
    revisionId: string;
    /**
     * Stays the same across revisions that change neither the unit's code, nor its access, nor what the
     * user is asked before its calls. Then nothing that runs is interrupted.
     */
    key: string;
}

/**
 * The place a unit occupies: its revisions come and go, the slot stays until the user removes the
 * unit. Each stream gives the current value on subscribe, then every change. While the unit is paused
 * there is nothing to run, so all that follows it stops as if an update had removed the code.
 *
 * Following a slot is how the parts of wyco keep up with an update. It does not grant access: every
 * call is still checked against the active revision.
 */
export interface SlotProvider {
    readonly unitId: string;

    /** The revision in use. Changes only when an update is allowed, not when one is saved. */
    readonly active$: Observable<RunnableRevision | null>;
    readonly active: RunnableRevision | null;

    /**
     * What the sources of the active revision say now that the user never agreed to. Empty unless that
     * keeps it from running.
     */
    readonly pausedBy$: Observable<readonly string[]>;
    readonly pausedBy: readonly string[];

    /** The update waiting for the user. */
    readonly waiting$: Observable<WaitingUpdate | null>;
    readonly waiting: WaitingUpdate | null;

    /** The same, also if a source changed since it was made, so that they can't decide on it. */
    readonly proposed: WaitingUpdate | null;

    /** Null while there is nothing to run. Emits only when its key changes. */
    readonly current$: Observable<CurrentVersion | null>;
    readonly current: CurrentVersion | null;
}

export interface SlotState {
    active: RunnableRevision | null;
    waiting: WaitingUpdate | null;
}

/** What the user's settings and the sources make of a unit at this moment. */
export interface SourceRules {
    /** What each call that it may make goes by, by capability ID. */
    accessInForce(unit: RecordedUnit): ReadonlyMap<string, CapabilityUse>;
    /** Why it can't go on as it was approved. Empty if it can. */
    changesAtSource(unit: RecordedUnit): string[];
    /** The same if every update that waits were in use. */
    changesOnceApproved(unit: RecordedUnit): string[];
}

/** Whether two revisions differ only in what their sources said when each was made. */
function isSameUnit(a: RunnableRevision, b: RunnableRevision): boolean {
    const [first, second] = [a, b].map(({ submitted, code }) => canonicalJson([submitted.manifest, code.source]));
    return first === second;
}

/** The gate's own side of a slot. Everything else receives it as a `SlotProvider`. */
export class UnitSlot implements SlotProvider {
    // One subject for both, so nobody can see an update as active and still waiting
    private readonly state = new BehaviorSubject<SlotState>({ active: null, waiting: null });

    readonly active$ = this.state.pipe(
        map(({ active }) => active),
        distinctUntilChanged(),
    );
    readonly pausedBy$ = this.state.pipe(
        map(() => this.pausedBy),
        distinctUntilChanged((before, after) => before.join("\n") === after.join("\n")),
    );
    readonly waiting$ = this.state.pipe(
        map(() => this.waiting),
        distinctUntilChanged(),
    );
    readonly current$ = this.state.pipe(
        map(() => this.current),
        distinctUntilChanged((before, after) => before?.key === after?.key),
    );

    constructor(
        readonly unitId: string,
        private readonly rules: SourceRules,
    ) {}

    get active(): RunnableRevision | null {
        return this.state.value.active;
    }

    get pausedBy(): readonly string[] {
        return this.active ? this.rules.changesAtSource(this.active) : [];
    }

    get proposed(): WaitingUpdate | null {
        const { active, waiting } = this.state.value;
        if (!active || !waiting || !isSameUnit(active, waiting.revision)) {
            return waiting;
        }
        // Built again only for a change in what it uses, and of no use once that is taken back
        const isNeeded = this.pausedBy.length > 0 || this.rules.changesOnceApproved(active).length > 0;
        return isNeeded ? waiting : null;
    }

    get waiting(): WaitingUpdate | null {
        const { proposed } = this;
        const isOutdated = proposed && this.rules.changesOnceApproved(proposed.revision).length > 0;
        return isOutdated ? null : proposed;
    }

    /** Call this only after the change is saved: subscribers act on it at once. */
    publish(state: SlotState): void {
        this.state.next(state);
    }

    /** Lets subscribers know what a change in a source means for them. */
    refresh(): void {
        this.publish(this.state.value);
    }

    /** Worked out each time, so that nobody has to be told first before a call is refused. */
    get current(): CurrentVersion | null {
        const revision = this.active;
        if (!revision || this.pausedBy.length > 0) {
            return null;
        }

        const { runs, input, output } = revision.manifest;
        const uses = [...this.rules.accessInForce(revision).values()];
        const content = canonicalJson([runs, input, output, uses, revision.code.source]);
        const key = crypto.createHash("sha256").update(content).digest("hex");
        return { revisionId: revision.id, key };
    }
}
