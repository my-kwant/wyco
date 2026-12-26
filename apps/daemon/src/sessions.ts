import crypto from "node:crypto";
import { filter, take, type Subscription } from "rxjs";
import type { SlotProvider } from "./slots.js";

export type ComponentName = "view" | "watcher";

/** Far more views than anyone has open. Tabs that close without saying so leave theirs behind. */
const MAX_VIEW_SESSIONS = 200;

export class SessionError extends Error {
    readonly code: "NOT_INSTALLED" | "OUTDATED";

    constructor(code: SessionError["code"], message: string) {
        super(message);
        this.name = "SessionError";
        this.code = code;
    }
}

/**
 * One open view or running program. The daemon issues it, and every call names it, so a caller
 * cannot choose which application or component it speaks for.
 */
export interface ComponentSession {
    readonly id: string;
    readonly appId: string;
    readonly component: ComponentName;
    /** Aborted when the session ends. */
    readonly ended: AbortSignal;
}

/** A live session, with the revision it is running right now. */
export interface Caller extends ComponentSession {
    readonly revisionId: string;
}

interface StoredSession extends ComponentSession {
    slot: SlotProvider;
    /** The version of the component that this session was issued for. */
    key: string;
    ending: AbortController;
    following: Subscription;
}

/**
 * Issues sessions, and ends each one when an update changes or removes its component. An update that
 * leaves the component as it was does not interrupt it: the session goes on in the new revision.
 */
export class SessionRegistry {
    private readonly sessions = new Map<string, StoredSession>();

    constructor(private readonly onEnd: (session: ComponentSession) => void = () => {}) {}

    /** Refuses if `key` names another version of the component than the active one. */
    open(slot: SlotProvider, component: ComponentName, key?: string): ComponentSession {
        const current = slot.component(component);
        if (!current) {
            throw new SessionError("NOT_INSTALLED", `"${slot.appId}" has no approved ${component}`);
        }
        if (key !== undefined && key !== current.key) {
            throw new SessionError("OUTDATED", `"${slot.appId}" was updated since this ${component} was loaded`);
        }

        const id = `ses_${crypto.randomBytes(24).toString("base64url")}`;
        const ending = new AbortController();
        const following = slot
            .component$(component)
            .pipe(
                filter((next) => next?.key !== current.key),
                take(1),
            )
            .subscribe(() => this.end(id));

        const session: StoredSession = {
            id,
            appId: slot.appId,
            component,
            ended: ending.signal,
            slot,
            key: current.key,
            ending,
            following,
        };
        this.sessions.set(id, session);
        this.dropOldestViews();
        return session;
    }

    /** Null once the session has ended. Checks the slot itself, and does not rely on being told. */
    find(id: string): Caller | null {
        const session = this.sessions.get(id);
        const current = session?.slot.component(session.component);
        if (!session || current?.key !== session.key) {
            return null;
        }

        const { appId, component, ended } = session;
        return { id, appId, component, ended, revisionId: current.revisionId };
    }

    end(id: string): void {
        const session = this.sessions.get(id);
        if (!session) {
            return;
        }

        this.sessions.delete(id);
        session.following.unsubscribe();
        session.ending.abort();
        this.onEnd(session);
    }

    private dropOldestViews(): void {
        const views = [...this.sessions.values()].filter(({ component }) => component === "view");
        for (const { id } of views.slice(0, Math.max(0, views.length - MAX_VIEW_SESSIONS))) {
            this.end(id);
        }
    }
}

/** Passes values on until the signal aborts, even if the source never notices. */
export async function* untilAborted<T>(source: AsyncIterable<T>, signal: AbortSignal): AsyncGenerator<T> {
    const iterator = source[Symbol.asyncIterator]();
    const aborted = new Promise<null>((resolve) => {
        if (signal.aborted) {
            resolve(null);
        } else {
            signal.addEventListener("abort", () => resolve(null), { once: true });
        }
    });

    try {
        while (!signal.aborted) {
            const next = await Promise.race([iterator.next(), aborted]);
            if (next === null || next.done || signal.aborted) {
                return;
            }
            yield next.value;
        }
    } finally {
        // Not awaited: a source that is stuck would never answer
        iterator.return?.().catch(() => {});
    }
}
