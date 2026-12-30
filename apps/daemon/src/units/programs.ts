import { defer, finalize, from, switchMap, type Observable } from "rxjs";
import type { WycoGate } from "../gate/gate.js";
import { codeInUse } from "./code.js";
import type { SlotProvider } from "./slots.js";
import type { WorkerSupervisor } from "./supervisor.js";
import { TurnQueue } from "./turns.js";

/** So that a view that is loaded again finds the program as it left it. */
const LINGER_MS = 5000;

/**
 * Runs the units in the background: those that the user switched on, and those that somebody follows.
 * Keeps each on the version in use, by following its slot. An update never switches one on. One that
 * was switched on and stops because it is paused starts again only if it goes on as it was.
 */
export class ProgramRunner {
    /** The version of each unit that the user switched on. */
    private readonly switchedOn = new Map<string, string>();

    /** How many calls follow each unit. */
    private readonly followers = new Map<string, number>();

    /** The version that each running program was started from. Null once its session has ended. */
    private readonly started = new Map<string, string | null>();

    /** One change at a time per unit, so an old program is gone before a new one starts. */
    private readonly turns = new TurnQueue();

    constructor(
        private readonly gate: WycoGate,
        private readonly supervisor: WorkerSupervisor,
        private readonly lingerMs = LINGER_MS,
    ) {
        gate.runUnitsWith((unitId) => this.follow(unitId));
        gate.slots$.subscribe((slot) => {
            const { unitId } = slot;
            slot.current$.subscribe((current) => {
                // Also if this is taken back before the program had time to stop
                if (this.started.has(unitId) && this.started.get(unitId) !== current?.key) {
                    this.started.set(unitId, null);
                }
                void this.turns.run(unitId, () => this.catchUp(slot));
            });
        });
        supervisor.ended$.subscribe((unitId) => {
            this.switchedOn.delete(unitId);
            this.started.delete(unitId);
        });
    }

    isSwitchedOn(unitId: string): boolean {
        return this.switchedOn.has(unitId) && this.supervisor.isRunning(unitId);
    }

    /** Runs a unit until the user switches it off. */
    switchOn(unitId: string): Promise<void> {
        return this.turns.run(unitId, async () => {
            const slot = this.slotOf(unitId);
            this.start(slot);
            this.switchedOn.set(unitId, this.started.get(unitId)!);
        });
    }

    /** One that is still followed goes on until nobody does. */
    switchOff(unitId: string): Promise<void> {
        return this.turns.run(unitId, async () => {
            this.switchedOn.delete(unitId);
            await this.stopIfUnused(unitId);
        });
    }

    /** What a unit sends: the latest values, and then each new one. Runs it for as long as anyone follows it. */
    private follow(unitId: string): Observable<unknown> {
        return defer(() => {
            const slot = this.slotOf(unitId);
            this.followers.set(unitId, (this.followers.get(unitId) ?? 0) + 1);
            return from(this.turns.run(unitId, async () => this.start(slot))).pipe(
                switchMap(() => this.supervisor.output$(unitId)),
                finalize(() => this.leave(unitId)),
            );
        });
    }

    private leave(unitId: string): void {
        this.followers.set(unitId, this.followers.get(unitId)! - 1);
        setTimeout(() => {
            void this.turns.run(unitId, () => this.stopIfUnused(unitId));
        }, this.lingerMs).unref();
    }

    private async stopIfUnused(unitId: string): Promise<void> {
        if (!this.switchedOn.has(unitId) && !this.followers.get(unitId)) {
            await this.stop(unitId);
        }
    }

    private slotOf(unitId: string): SlotProvider {
        const slot = this.gate.getUnit(unitId)?.slot;
        if (!slot) {
            throw new Error(`Unit "${unitId}" not found`);
        }
        return slot;
    }

    /** Leaves one that already runs as it is. */
    private start(slot: SlotProvider): void {
        const { unitId } = slot;
        if (this.supervisor.isRunning(unitId)) {
            return;
        }
        const code = codeInUse(slot);
        if (!code) {
            throw new Error(`"${unitId}" has no approved version to run`);
        }
        this.supervisor.start(unitId, code.bundle);
        this.started.set(unitId, code.key);
    }

    private async stop(unitId: string): Promise<void> {
        await this.supervisor.stop(unitId);
        this.started.delete(unitId);
    }

    /** Compares with the slot as it is now, so several quick updates cause one restart. */
    private async catchUp(slot: SlotProvider): Promise<void> {
        const { unitId } = slot;
        const wasRunning = this.started.has(unitId);
        try {
            if (wasRunning && this.started.get(unitId) !== slot.current?.key) {
                await this.stop(unitId);
            }

            // Not before this: the unit may have been removed or paused while the old program stopped
            const key = slot.current?.key;
            if (key === undefined) {
                return;
            }
            if (wasRunning || this.switchedOn.get(unitId) === key) {
                this.start(slot);
            }
            if (this.switchedOn.has(unitId)) {
                this.keepSwitchedOn(unitId, key);
            }
        } catch (err) {
            // The update itself went through; the shell shows that its program is not running
            console.error(`wyco daemon could not restart "${unitId}":`, err);
        }
    }

    /** On the new version if that runs now, and otherwise off: the user has not switched that one on. */
    private keepSwitchedOn(unitId: string, key: string): void {
        if (this.supervisor.isRunning(unitId)) {
            this.switchedOn.set(unitId, key);
        } else {
            this.switchedOn.delete(unitId);
        }
    }
}
