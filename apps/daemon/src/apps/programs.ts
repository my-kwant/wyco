import type { WycoGate } from "../gate/gate.js";
import { activeComponent } from "./components.js";
import type { SlotProvider } from "./slots.js";
import type { WorkerSupervisor } from "./supervisor.js";
import { TurnQueue } from "./turns.js";

/**
 * Starts and stops each app's program, and keeps a running one on the active revision by following
 * its slot. An update never starts a program that is not running. One that stops because its app is
 * paused starts again only if the app goes on as it was.
 */
export class ProgramRunner {
    /** The key of the component that a program was started from, for as long as it is the one in use. */
    private readonly started = new Map<string, string>();

    /** The same for programs that ran until their app was paused. */
    private readonly paused = new Map<string, string>();

    /** One change at a time per app, so an old program is gone before a new one starts. */
    private readonly turns = new TurnQueue();

    constructor(
        private readonly gate: WycoGate,
        private readonly supervisor: WorkerSupervisor,
    ) {
        gate.slots$.subscribe((slot) => {
            slot.component$("watcher").subscribe(() => this.replace(slot));
        });
    }

    start(appId: string): Promise<void> {
        return this.turns.run(appId, async () => this.startNow(appId));
    }

    stop(appId: string): Promise<void> {
        return this.turns.run(appId, () => {
            this.paused.delete(appId);
            return this.supervisor.stopWatcher(appId);
        });
    }

    private startNow(appId: string): void {
        const program = activeComponent(this.gate, appId, "watcher");
        if (!program) {
            throw new Error(`No compiled watcher bundle found for "${appId}"`);
        }
        this.supervisor.startWatcher(appId, program.bundle);
        this.started.set(appId, program.key);
    }

    /** The program that ran until now, if any, is no longer the one in use. */
    private replace(slot: SlotProvider): void {
        const { appId } = slot;
        // At once, and also if it is not running: a new view must not get what the old program
        // sent, and may open before that program has stopped
        this.supervisor.forgetEmissions(appId);

        const key = this.started.get(appId);
        this.started.delete(appId);
        if (key && slot.pausedBy.length > 0 && this.supervisor.isRunning(appId)) {
            this.paused.set(appId, key);
        }
        void this.turns.run(appId, () => this.catchUp(slot));
    }

    /** Compares with the slot as it is now, so several quick updates cause one restart. */
    private async catchUp(slot: SlotProvider): Promise<void> {
        const { appId } = slot;
        const wanted = slot.component("watcher");
        const isOutdated = this.supervisor.isRunning(appId) && !this.started.has(appId);
        const isBack = wanted !== null && this.paused.get(appId) === wanted.key;
        if (wanted) {
            this.paused.delete(appId);
        }
        if (!isOutdated && !isBack) {
            return;
        }

        try {
            await this.supervisor.stopWatcher(appId);
            // Not `wanted`: the app may have been removed or paused while the old program stopped
            if (slot.component("watcher")) {
                this.startNow(appId);
            }
        } catch (err) {
            // The update itself went through; the shell shows that its program is not running
            console.error(`wyco daemon could not restart the program of "${appId}":`, err);
        }
    }
}
