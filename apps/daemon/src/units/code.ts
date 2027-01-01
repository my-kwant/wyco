import { compileProgram, compileView, withTurnedOff, type BundleResult } from "../build/compiler.js";
import type { DescribedEnvironment } from "../gate/environments.js";
import { turnedOffIn } from "../gate/turned-off.js";
import { refuseWhilePaused } from "./sessions.js";
import type { SlotProvider } from "./slots.js";

/** Turns the source of a unit into code that can run. */
export function buildUnit(environment: DescribedEnvironment, source: string): Promise<BundleResult> {
    return environment.runs === "screen" ? compileView(environment, source) : compileProgram(environment, source);
}

/**
 * The code of the active revision, or null if there is none. Never the draft's, nor that of a waiting
 * update. Throws while the unit is paused.
 */
export function codeInUse(slot: SlotProvider): { key: string; bundle: string } | null {
    refuseWhilePaused(slot);
    const { active, current } = slot;
    return active && current
        ? { key: current.key, bundle: withTurnedOff(active.code.bundle, turnedOffIn(active)) }
        : null;
}
