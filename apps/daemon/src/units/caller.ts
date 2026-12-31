import type { UnitManifest } from "@wyco/core";

let lastMoment = 0;

/** The time in milliseconds, but never the same twice. So it always tells what came first. */
export function nextMoment(): number {
    lastMoment = Math.max(performance.now(), lastMoment + 0.001);
    return lastMoment;
}

/**
 * How an agent came to start a program: the user has just allowed it, or they let agents do that without
 * asking for a while.
 */
export type AgentStart = "allowed" | "unasked";

/**
 * The user pressed something in a view, or allowed a call or a start. Everything that follows from the same
 * press has the same object.
 */
export interface Press {
    readonly at: number;
    readonly moment: number;
    /** An agent started the run, and the user wasn't asked. It counts like a press, except for a locked device. */
    readonly isUnasked: boolean;
}

/** `msAgo` is how long the shell already knows about it: what the user did meanwhile is newer. */
export function pressNow(msAgo = 0, isUnasked = false): Press {
    return { at: Date.now() - msAgo, moment: nextMoment() - msAgo, isUnasked };
}

/**
 * One open view or running program. The daemon issues it, and every call names it, so a caller
 * cannot choose which unit it speaks for.
 */
export interface Session {
    readonly id: string;
    readonly unitId: string;
    readonly runs: UnitManifest["runs"];
    /** The run answers one call by an agent, and ends with that. */
    readonly answersAgent: boolean;
    /** Aborted when the session ends. */
    readonly ended: AbortSignal;
}

/** A live session, with the revision it is running right now. */
export interface Caller extends Session {
    readonly revisionId: string;
    /** The last one in this view that a call followed. A run that an agent started begins with one. */
    readonly press: Press | null;
    /** The run that started this one for itself. Null for an open view, and for a run that all share. */
    readonly caller: Caller | null;
    /** Who follows this run at the moment. Only a run that all share has any. */
    users(): Use[];
}

/** One run follows the program that all share. */
export interface Use {
    readonly by: Caller;
    readonly since: number;
    /** Set if it began because the user pressed something. */
    readonly press: Press | null;
}

/** Where a run comes from in the end: the open view, or the program that all share. */
export function originOf(caller: Caller): Caller {
    return caller.caller ? originOf(caller.caller) : caller;
}

/** Everyone that a run works for, also through other programs. */
export function usesOf(run: Caller): Use[] {
    return run.users().flatMap((use) => [use, ...usesOf(use.by)]);
}
