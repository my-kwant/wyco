import { Subject, type Observable } from "rxjs";
import type { Caller } from "../units/caller.js";

/**
 * What programs couldn't do because the user has to be asked first. They have no view to ask in, so without
 * this nobody would notice.
 */
export class BlockedCalls {
    /** The capability IDs of the latest version of each unit that was blocked, by unit ID. */
    private readonly blocked = new Map<string, { revisionId: string; ids: Set<string> }>();
    private readonly added = new Subject<void>();

    /** Not for a call that is blocked again. */
    readonly added$: Observable<void> = this.added.asObservable();

    add({ unitId, revisionId }: Caller, capabilityId: string): void {
        const ids = this.of(unitId, revisionId);
        if (ids.has(capabilityId)) {
            return;
        }
        this.blocked.set(unitId, { revisionId, ids: new Set([...ids, capabilityId]) });
        this.added.next();
    }

    of(unitId: string, revisionId: string): ReadonlySet<string> {
        const latest = this.blocked.get(unitId);
        return latest?.revisionId === revisionId ? latest.ids : new Set();
    }

    forget(unitId: string): void {
        this.blocked.delete(unitId);
    }
}
