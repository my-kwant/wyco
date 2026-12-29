import crypto from "node:crypto";
import type { ComponentName } from "@wyco/core";
import { BehaviorSubject, distinctUntilChanged, map, type Observable } from "rxjs";
import type { RecordedApp } from "../gate/access.js";
import type { CapabilityUse, Environments } from "../gate/environments.js";
import { canonicalJson, type Revision } from "./revisions.js";

/** The parts of a revision needed to run it. */
export interface RunnableRevision
    extends Pick<
        Revision,
        "id" | "installation_id" | "number" | "parent_id" | "submitted_by" | "manifest" | "files" | "view_check"
    > {
    /** What each component may use, as it was saved with the revision. */
    access: Environments;
}

export interface WaitingUpdate {
    revision: RunnableRevision;
    /** How it widens access compared with the active revision. */
    reasons: string[];
}

export interface ActiveComponent {
    name: ComponentName;
    revisionId: string;
    /**
     * Stays the same across revisions that change neither the component's code, nor its access, nor
     * what the user is asked before its calls. That last one can depend on other components: a view
     * may hold private values it got from the program, after the program can no longer read them.
     */
    key: string;
}

/**
 * The place an application occupies: its revisions come and go, the slot stays until the user
 * removes the app. Each stream gives the current value on subscribe, then every change. While the app
 * is paused it has no components, so all that follows one stops as if an update had removed it.
 *
 * Following a slot is how the parts of wyco keep up with an update. It does not grant access: every
 * call is still checked against the active revision.
 */
export interface SlotProvider {
    readonly appId: string;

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

    /** One component of the active revision. Emits only when its key changes. */
    component$(name: ComponentName): Observable<ActiveComponent | null>;
    component(name: ComponentName): ActiveComponent | null;
}

export interface SlotState {
    active: RunnableRevision | null;
    waiting: WaitingUpdate | null;
}

/** What the user's settings and the sources make of an app at this moment. */
export interface SourceRules {
    /** What each call that it may make goes by, by capability ID. */
    accessInForce(app: RecordedApp): ReadonlyMap<string, CapabilityUse>;
    /** Why it can't go on as it was approved. Empty if it can. */
    changesAtSource(app: RecordedApp): string[];
}

/** Whether two revisions differ only in what their sources said when each was made. */
function isSameApp(a: RunnableRevision, b: RunnableRevision): boolean {
    const [first, second] = [a, b].map(({ manifest, files }) =>
        canonicalJson([manifest, Object.entries(files).map(([name, { source }]) => [name, source])]),
    );
    return first === second;
}

/** The gate's own side of a slot. Everything else receives it as a `SlotProvider`. */
export class AppSlot implements SlotProvider {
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

    constructor(
        readonly appId: string,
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
        // Offered while the app was paused, and of no use once the source is back to what it was
        const isUndone =
            active && waiting && isSameApp(active, waiting.revision) && this.pausedBy.length === 0;
        return isUndone ? null : waiting;
    }

    get waiting(): WaitingUpdate | null {
        const { proposed } = this;
        const isOutdated = proposed && this.rules.changesAtSource(proposed.revision).length > 0;
        return isOutdated ? null : proposed;
    }

    component$(name: ComponentName): Observable<ActiveComponent | null> {
        return this.state.pipe(
            map(() => this.component(name)),
            distinctUntilChanged((before, after) => before?.key === after?.key),
        );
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
    component(name: ComponentName): ActiveComponent | null {
        const revision = this.active;
        const file = revision?.files[name];
        const component = revision?.manifest.components[name];
        if (!revision || !file || !component || this.pausedBy.length > 0) {
            return null;
        }

        // Only its own: what else the app uses is of no concern to this component
        const inForce = this.rules.accessInForce(revision);
        const uses = revision.access[name]?.capabilities.map(({ id }) => inForce.get(id));

        const content = canonicalJson([component, uses, file.source]);
        const key = crypto.createHash("sha256").update(content).digest("hex");
        return { name, revisionId: revision.id, key };
    }
}
