import crypto from "node:crypto";
import { runsPerCall, type ReportedPress } from "@wyco/core/shell";
import { filter, take, type Subscription } from "rxjs";
import { nextMoment, pressNow, type AgentStart, type Caller, type Press, type Session, type Use } from "./caller.js";
import type { SlotProvider } from "./slots.js";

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
    press: (Press & { number: number }) | null;
}

/** That of a view, or of a program that all share, which follows another such program. */
type StoredUse = Omit<Use, "by"> & { sessionId: string };

/**
 * Issues sessions, and ends each one when its unit is paused or removed, or when an update changes its
 * code, its access or what the user is asked before its calls. Any other update does not interrupt it:
 * the session goes on in the new revision.
 */
export class SessionRegistry {
    private readonly sessions = new Map<string, StoredSession>();
    /** Who follows the programs that all share, by unit ID. */
    private readonly uses = new Map<string, Set<StoredUse>>();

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
            answersAgent: !caller && runsPerCall(active.manifest),
            ended: ending.signal,
            slot,
            callerId: caller?.id ?? null,
            key: current.key,
            ending,
            following,
            press: null,
        };
        this.sessions.set(id, session);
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

        const { unitId, runs, answersAgent, ended, callerId, press } = session;
        const caller = callerId === null ? null : this.find(callerId);
        if (callerId !== null && !caller) {
            return null;
        }
        const users = () => (runs === "background" && !caller ? this.usersOf(unitId) : []);
        return { id, unitId, runs, answersAgent, ended, revisionId: current.revisionId, press, caller, users };
    }

    /** Notes that a run follows the program that all share. Call what this returns once it leaves. */
    follow(programId: string, { id: sessionId }: Session, press: Press | null): () => void {
        const use: StoredUse = { sessionId, since: nextMoment(), press };
        const uses = this.uses.get(programId) ?? new Set();
        this.uses.set(programId, uses.add(use));
        return () => void uses.delete(use);
    }

    /** Notes a press that a call follows. Only the first one that names it says when that was. */
    notePress(id: string, { number, ms_ago: msAgo }: ReportedPress): void {
        const session = this.sessions.get(id);
        if (session && number > (session.press?.number ?? 0)) {
            session.press = { number, ...pressNow(msAgo) };
        }
    }

    /** Notes that an agent started this run. Nobody can press anything in it. */
    noteAgentStart(id: string, agentStart: AgentStart): void {
        this.sessions.get(id)!.press = { number: 1, ...pressNow(0, agentStart === "unasked") };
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

    private usersOf(programId: string): Use[] {
        return [...(this.uses.get(programId) ?? [])].flatMap(({ sessionId, since, press }) => {
            const by = this.find(sessionId);
            return by ? [{ by, since, press }] : [];
        });
    }
}
