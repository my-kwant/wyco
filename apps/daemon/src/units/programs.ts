import { runsPerCall } from "@wyco/core/shell";
import {
    NEVER,
    asapScheduler,
    defer,
    dematerialize,
    finalize,
    from,
    materialize,
    observeOn,
    switchMap,
    take,
    throwIfEmpty,
    type Observable,
} from "rxjs";
import { UnitCallError } from "../gate/calls.js";
import type { ProgramSwitch } from "../gate/agent-switching.js";
import type { UnitRunner, WycoGate } from "../gate/gate.js";
import type { AgentStart, Caller } from "./caller.js";
import { codeInUse } from "./code.js";
import type { SlotProvider } from "./slots.js";
import type { WorkerSupervisor } from "./supervisor.js";
import { TurnQueue } from "./turns.js";

/** So that a view that is loaded again finds the program as it left it. */
const LINGER_MS = 5000;

function isPerCall({ active }: SlotProvider): boolean {
    return active !== null && runsPerCall(active.manifest);
}

/**
 * Runs the units in the background: those that the user or an agent switched on, and those that somebody
 * uses. Most have one run for all, and those that take an input or give one answer have one for each call.
 * Keeps each on the version in use, by following its slot. An update never switches one on. One that was
 * switched on and stops because it is paused starts again only if it goes on as it was.
 */
export class ProgramRunner implements ProgramSwitch, UnitRunner {
    /** The version of each unit that is switched on. */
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
        gate.runUnitsWith(this);
        gate.switching.switchWith(this);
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

    run(unitId: string, input: unknown, caller?: Caller): Observable<unknown> {
        return defer(() => {
            const slot = this.slotOf(unitId);
            return isPerCall(slot) ? this.runFor(slot, input, caller) : this.follow(unitId, caller);
        });
    }

    read(unitId: string): Observable<unknown> {
        return this.supervisor.whileRunning$(unitId);
    }

    /**
     * Runs a unit until it is switched off. If an agent does this for one that runs already, but waits for
     * something like the light, it starts over: it may have made its only change long ago.
     */
    switchOn(unitId: string, agentStart?: AgentStart): Promise<void> {
        return this.turns.run(unitId, async () => {
            const slot = this.slotOf(unitId);
            if (isPerCall(slot)) {
                throw new Error(`"${unitId}" only runs when something uses it`);
            }
            if (agentStart && this.waitsForDevice(unitId)) {
                await this.stop(unitId);
            }
            this.start(slot, agentStart);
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
    private follow(unitId: string, caller?: Caller): Observable<unknown> {
        return defer(() => {
            const slot = this.slotOf(unitId);
            this.followers.set(unitId, (this.followers.get(unitId) ?? 0) + 1);
            return from(this.turns.run(unitId, async () => this.start(slot))).pipe(
                switchMap(() => this.supervisor.output$(unitId)),
                finalize(() => this.leave(unitId, caller)),
            );
        });
    }

    /**
     * What a unit sends to one caller, in a run of its own. If an update replaces that, one that streams
     * starts again. One that gives an answer fails instead, because it may have done something already.
     */
    private runFor(slot: SlotProvider, input: unknown, caller?: Caller): Observable<unknown> {
        const { unitId, active } = slot;
        const givesAnswer = active?.manifest.output?.shape === "request";
        const values$ = slot.current$.pipe(
            // Later, because an update that the caller doesn't fit ends the caller first
            observeOn(asapScheduler),
            switchMap((_, index) => {
                if (givesAnswer && index > 0) {
                    throw new UnitCallError("UNIT_FAILED", `"${unitId}" was updated before it answered`);
                }
                const code = slot.current && codeInUse(slot);
                return code ? this.supervisor.run$(slot, code, input, caller).pipe(materialize()) : NEVER;
            }),
            dematerialize(),
        );
        return givesAnswer
            ? values$.pipe(
                  take(1),
                  throwIfEmpty(() => new UnitCallError("UNIT_FAILED", `"${unitId}" ended without an answer`)),
              )
            : values$;
    }

    private leave(unitId: string, caller?: Caller): void {
        this.followers.set(unitId, this.followers.get(unitId)! - 1);
        // What the user switches off in a view has to stop at once. A view that is gone may be back in a moment.
        const isSwitchedOff = caller?.ended.aborted === false && this.gate.registry.get(unitId)?.program?.canChange;
        setTimeout(() => {
            void this.turns.run(unitId, () => this.stopIfUnused(unitId));
        }, isSwitchedOff ? 0 : this.lingerMs).unref();
    }

    private async stopIfUnused(unitId: string): Promise<void> {
        if (!this.switchedOn.has(unitId) && !this.followers.get(unitId)) {
            await this.stop(unitId);
        }
    }

    private waitsForDevice(unitId: string): boolean {
        return this.gate.registry.devices().some((device) => device.isWaitedForBy(unitId));
    }

    private slotOf(unitId: string): SlotProvider {
        const slot = this.gate.getUnit(unitId)?.slot;
        if (!slot) {
            throw new Error(`Unit "${unitId}" not found`);
        }
        return slot;
    }

    /** Leaves one that already runs as it is. */
    private start(slot: SlotProvider, agentStart?: AgentStart): void {
        const { unitId } = slot;
        if (this.supervisor.isRunning(unitId)) {
            return;
        }
        const code = codeInUse(slot);
        if (!code) {
            throw new Error(`"${unitId}" has no approved version to run`);
        }
        this.supervisor.start(unitId, code.bundle, agentStart);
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
            if (isPerCall(slot)) {
                this.switchedOn.delete(unitId);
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

    /** On the new version if that runs now, and otherwise off: nobody has switched that one on. */
    private keepSwitchedOn(unitId: string, key: string): void {
        if (this.supervisor.isRunning(unitId)) {
            this.switchedOn.set(unitId, key);
        } else {
            this.switchedOn.delete(unitId);
        }
    }
}
