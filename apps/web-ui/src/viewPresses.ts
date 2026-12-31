import { PRESS_COUNTS_MS, type ReportedPress } from "@wyco/core/shell";
import type { ViewReport } from "./viewFocus.js";

/** A report comes on another port than the call that follows it, and can be a little later. */
const REPORT_DELAY_MS = 50;
/** By then, a view has usually begun what a press is for. */
const EFFECT_DELAY_MS = 150;

/**
 * Knows whether the user has just pressed something in a view, so that wyco can tell what they want from
 * what the view does by itself.
 */
export class ViewPresses {
    private readonly now: () => number;
    private last = { number: 0, at: -Infinity };
    private onEffect = () => {};

    /** `port` is the one that the view's own page reports on. The unit's code can't reach it. */
    constructor(port: Pick<MessagePort, "addEventListener">, now = () => performance.now()) {
        this.now = now;
        port.addEventListener("message", ({ data: { type, late } }: MessageEvent<ViewReport>) => {
            if (type === "pointerdown" || type === "pointerup" || type === "keydown") {
                this.last = { number: this.last.number + 1, at: now() - late };
            }
            // Buttons do nothing before the pointer is up
            if (type === "pointerup" || type === "keydown") {
                setTimeout(() => this.onEffect(), EFFECT_DELAY_MS);
            }
        });
    }

    /** Calls back after each press, once the view has had time to do something with it. */
    afterEach(callback: () => void): void {
        this.onEffect = callback;
    }

    /** The press that a call made now follows, if there was one. */
    recent(): ReportedPress | undefined {
        const { number, at } = this.last;
        const msAgo = Math.max(this.now() - at, 0);
        return msAgo < PRESS_COUNTS_MS ? { number, ms_ago: msAgo } : undefined;
    }

    /** The same, for a call that depends on it. */
    async recentOrLate(): Promise<ReportedPress | undefined> {
        if (this.recent() === undefined) {
            await new Promise((resolve) => setTimeout(resolve, REPORT_DELAY_MS));
        }
        return this.recent();
    }
}
