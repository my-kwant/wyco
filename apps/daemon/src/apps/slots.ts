import crypto from "node:crypto";
import { grantsOf, type ApplicationManifest, type ComponentName, type ConfirmationMode } from "@wyco/core";
import { BehaviorSubject, distinctUntilChanged, map, type Observable } from "rxjs";
import { canonicalJson, type Revision } from "./revisions.js";

/** The parts of a revision needed to run it. */
export type RunnableRevision = Pick<
    Revision,
    | "id"
    | "installation_id"
    | "number"
    | "parent_id"
    | "submitted_by"
    | "manifest"
    | "files"
    | "environments"
    | "view_check"
>;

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

    /** One component of the active revision. Emits only when its key changes. */
    component$(name: ComponentName): Observable<ActiveComponent | null>;
    component(name: ComponentName): ActiveComponent | null;
}

export interface SlotState {
    active: RunnableRevision | null;
    waiting: WaitingUpdate | null;
}

/** What the user is asked before each call that an app may make, by capability ID. */
export type ConfirmationRules = (manifest: ApplicationManifest) => Record<string, ConfirmationMode>;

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

    constructor(
        readonly appId: string,
        private readonly confirmationsFor: ConfirmationRules,
    ) {}

    get active(): RunnableRevision | null {
        return this.state.value.active;
    }

    get waiting(): WaitingUpdate | null {
        return this.state.value.waiting;
    }

    component$(name: ComponentName): Observable<ActiveComponent | null> {
        return this.active$.pipe(
            map((active) => this.componentOf(active, name)),
            distinctUntilChanged((before, after) => before?.key === after?.key),
        );
    }

    component(name: ComponentName): ActiveComponent | null {
        return this.componentOf(this.active, name);
    }

    /** Call this only after the change is saved: subscribers act on it at once. */
    publish(state: SlotState): void {
        this.state.next(state);
    }

    private componentOf(
        revision: RunnableRevision | null,
        name: ComponentName,
    ): ActiveComponent | null {
        const file = revision?.files[name];
        const component = revision?.manifest.components[name];
        if (!revision || !file || !component) {
            return null;
        }

        const { manifest } = revision;
        // Who else uses a capability is of no concern to this component
        const grants = grantsOf(manifest, name).map(({ used_by: _, ...terms }) => terms);
        const confirmations = this.confirmationsFor(manifest);
        const asks = grants.map(({ id }) => confirmations[id] ?? null);

        const content = canonicalJson([component, grants, asks, file.source]);
        const key = crypto.createHash("sha256").update(content).digest("hex");
        return { name, revisionId: revision.id, key };
    }
}
