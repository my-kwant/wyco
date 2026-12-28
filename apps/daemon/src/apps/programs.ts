import type { WycoGate } from "../gate/gate.js";
import type { SlotProvider } from "./slots.js";
import type { WorkerSupervisor } from "./supervisor.js";
import { TurnQueue } from "./turns.js";

export interface BuiltComponent {
    key: string;
    bundle: string;
}

/**
 * Starts and stops each app's program, and keeps a running one on the active revision by following
 * its slot. An update never starts a program that is not running.
 */
export class ProgramRunner {
    /** The key of the component that each program was started from. */
    private readonly started = new Map<string, string>();

    /** One change at a time per app, so an old program is gone before a new one starts. */
    private readonly turns = new TurnQueue();

    constructor(
        private readonly gate: WycoGate,
        private readonly supervisor: WorkerSupervisor,
        /** The program of the active revision, or null if it has none that builds. */
        private readonly build: (appId: string) => Promise<BuiltComponent | null>,
    ) {
        gate.slots$.subscribe((slot) => {
            slot.component$("watcher").subscribe(() => {
                // At once, and also if it is not running: a new view must not get what the old
                // program sent, and may open before that program has stopped
                supervisor.forgetEmissions(slot.appId);
                void this.turns.run(slot.appId, () => this.catchUp(slot));
            });
        });
    }

    start(appId: string): Promise<void> {
        return this.turns.run(appId, () => this.startNow(appId));
    }

    stop(appId: string): Promise<void> {
        return this.turns.run(appId, () => this.supervisor.stopWatcher(appId));
    }

    private async startNow(appId: string): Promise<void> {
        let program = await this.build(appId);
        // Updated while it was being built
        while (program && program.key !== this.gate.getApp(appId)?.slot.component("watcher")?.key) {
            program = await this.build(appId);
        }
        if (!program) {
            throw new Error(`No compiled watcher bundle found for "${appId}"`);
        }
        this.supervisor.startWatcher(appId, program.bundle);
        this.started.set(appId, program.key);
    }

    /** Compares with the slot as it is now, so several quick updates cause one restart. */
    private async catchUp(slot: SlotProvider): Promise<void> {
        const { appId } = slot;
        const wanted = slot.component("watcher");
        if (!this.supervisor.isRunning(appId) || this.started.get(appId) === wanted?.key) {
            return;
        }

        try {
            await this.supervisor.stopWatcher(appId);
            if (wanted) {
                await this.startNow(appId);
            }
        } catch (err) {
            // The update itself went through; the shell shows that its program is not running
            console.error(`wyco daemon could not restart the program of "${appId}":`, err);
        }
    }
}
