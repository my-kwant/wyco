import crypto from "node:crypto";
import { filter, take, type Subscription } from "rxjs";
import type { Caller, Session } from "./caller.js";
import type { SlotProvider } from "./slots.js";

/** Far more views than anyone has open. Tabs that close without saying so leave theirs behind. */
const MAX_VIEW_SESSIONS = 200;

export class SessionError extends Error {
    readonly code: "NOT_INSTALLED" | "OUTDATED" | "PAUSED";

    constructor(code: SessionError["code"], message: string) {
        super(message);
        this.name = "SessionError";
        this.code = code;
    }
}

export function refuseWhilePaused({ unitId, pausedBy }: SlotProvider): void {
    if (pausedBy.length > 0) {
        throw new SessionError("PAUSED", `"${unitId}" is paused. ${pausedBy.join(". ")}`);
    }
}

interface StoredSession extends Session {
    callerId: string | null;
    slot: SlotProvider;
    /** The version that this session was issued for. */
    key: string;
    ending: AbortController;
    following: Subscription;
}

/**
 * Issues sessions, and ends each one when its unit is paused or removed, or when an update changes its
 * code, its access or what the user is asked before its calls. Any other update does not interrupt it:
 * the session goes on in the new revision.
 */
export class SessionRegistry {
    private readonly sessions = new Map<string, StoredSession>();

    constructor(private readonly onEnd: (session: Session) => void = () => {}) {}

    /** Refuses if `key` names another version than the one in use. `caller` is what this run is for. */
    open(slot: SlotProvider, key?: string, caller?: Caller): Session {
        refuseWhilePaused(slot);
        const { active, current } = slot;
        if (!active || !current) {
            throw new SessionError("NOT_INSTALLED", `"${slot.unitId}" has no approved version`);
        }
        if (key !== undefined && key !== current.key) {
            throw new SessionError("OUTDATED", `"${slot.unitId}" was updated since this version was loaded`);
        }

        const id = `ses_${crypto.randomBytes(24).toString("base64url")}`;
        const ending = new AbortController();
        const following = slot.current$
            .pipe(
                filter((next) => next?.key !== current.key),
                take(1),
            )
            .subscribe(() => this.end(id));

        const session: StoredSession = {
            id,
            unitId: slot.unitId,
            runs: active.manifest.runs,
            ended: ending.signal,
            slot,
            callerId: caller?.id ?? null,
            key: current.key,
            ending,
            following,
        };
        this.sessions.set(id, session);
        this.dropOldestViews();
        return session;
    }

    /**
     * Null once the session has ended, or that of the run it is for. Checks the slots themselves, and does
     * not rely on being told.
     */
    find(id: string): Caller | null {
        const session = this.sessions.get(id);
        const current = session?.slot.current;
        if (!session || !current || current.key !== session.key) {
            return null;
        }

        const { unitId, runs, ended, callerId } = session;
        const caller = callerId === null ? null : this.find(callerId);
        if (callerId !== null && !caller) {
            return null;
        }
        return { id, unitId, runs, ended, revisionId: current.revisionId, caller };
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
        const views = [...this.sessions.values()].filter(({ runs }) => runs === "screen");
        for (const { id } of views.slice(0, Math.max(0, views.length - MAX_VIEW_SESSIONS))) {
            this.end(id);
        }
    }
}
