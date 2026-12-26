import crypto from "node:crypto";
import { BehaviorSubject, distinctUntilChanged, map, type Observable } from "rxjs";
import { canonicalJson, type Revision } from "./revisions.js";

/** The parts of a revision needed to run it. */
export type RunnableRevision = Pick<
    Revision,
    "id" | "installation_id" | "number" | "parent_id" | "manifest" | "files" | "view_check"
>;

export interface WaitingUpdate {
    revision: RunnableRevision;
    /** How it widens access compared with the active revision. */
    reasons: string[];
}

export interface ActiveComponent {
    name: string;
    revisionId: string;
    /** Stays the same across revisions that change neither the component's code nor its access. */
    key: string;
}

/**
 * The place an application occupies: its revisions come and go, the slot stays. Each stream gives
 * the current value on subscribe, then every change.
 *
 * Following a slot is how the parts of wyco keep up with an update. It does not grant access: every
 * call is still checked against the active revision.
 */
export interface SlotProvider {
    readonly appId: string;

    /** The revision in use. Changes only when an update is allowed, not when one is saved. */
    readonly active$: Observable<RunnableRevision | null>;
    readonly active: RunnableRevision | null;

    /** The update waiting for the user. */
    readonly waiting$: Observable<WaitingUpdate | null>;
    readonly waiting: WaitingUpdate | null;

    /** One component of the active revision. Emits only when its own code or access changes. */
    component$(name: string): Observable<ActiveComponent | null>;
    component(name: string): ActiveComponent | null;
}

export interface SlotState {
    active: RunnableRevision | null;
    waiting: WaitingUpdate | null;
}

/** The gate's own side of a slot. Everything else receives it as a `SlotProvider`. */
export class AppSlot implements SlotProvider {
    // One subject for both, so nobody can see an update as active and still waiting
    private readonly state = new BehaviorSubject<SlotState>({ active: null, waiting: null });

    readonly active$ = this.state.pipe(
        map(({ active }) => active),
        distinctUntilChanged(),
    );
    readonly waiting$ = this.state.pipe(
        map(({ waiting }) => waiting),
        distinctUntilChanged(),
    );

    constructor(readonly appId: string) {}

    get active(): RunnableRevision | null {
        return this.state.value.active;
    }

    get waiting(): WaitingUpdate | null {
        return this.state.value.waiting;
    }

    component$(name: string): Observable<ActiveComponent | null> {
        return this.active$.pipe(
            map((active) => componentOf(active, name)),
            distinctUntilChanged((before, after) => before?.key === after?.key),
        );
    }

    component(name: string): ActiveComponent | null {
        return componentOf(this.active, name);
    }

    /** Call this only after the change is saved: subscribers act on it at once. */
    publish(state: SlotState): void {
        this.state.next(state);
    }
}

function componentOf(revision: RunnableRevision | null, name: string): ActiveComponent | null {
    const file = revision?.files[name];
    const components: Record<string, { allowed_capabilities: string[] } | undefined> =
        revision?.manifest.components ?? {};
    const component = components[name];
    if (!revision || !file || !component) {
        return null;
    }

    const grants = revision.manifest.capabilities.filter((grant) =>
        component.allowed_capabilities.includes(grant.id),
    );
    const content = canonicalJson([component, grants, file.source]);
    const key = crypto.createHash("sha256").update(content).digest("hex");
    return { name, revisionId: revision.id, key };
}
