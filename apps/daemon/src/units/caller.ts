import type { UnitManifest } from "@wyco/core";

/**
 * One open view or running program. The daemon issues it, and every call names it, so a caller
 * cannot choose which unit it speaks for.
 */
export interface Session {
    readonly id: string;
    readonly unitId: string;
    readonly runs: UnitManifest["runs"];
    /** Aborted when the session ends. */
    readonly ended: AbortSignal;
}

/** A live session, with the revision it is running right now. */
export interface Caller extends Session {
    readonly revisionId: string;
    /** The run that started this one for itself. Null for an open view, and for a run that all share. */
    readonly caller: Caller | null;
}

/** Where a run comes from in the end: the open view, or the program that all share. */
export function originOf(caller: Caller): Caller {
    return caller.caller ? originOf(caller.caller) : caller;
}
