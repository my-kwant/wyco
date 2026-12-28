import type { ComponentName } from "@wyco/core";
import { bundleViewComponent, compileAndBundleWatcher, type BundleResult } from "../build/compiler.js";
import type { DescribedEnvironment } from "../gate/environments.js";
import type { WycoGate } from "../gate/gate.js";
import { refuseWhilePaused } from "./sessions.js";

export interface BuiltComponent {
    key: string;
    bundle: string;
}

/** Turns the source of a view or program into code that can run. */
export function buildComponent(environment: DescribedEnvironment, source: string): Promise<BundleResult> {
    const build = environment.component === "watcher" ? compileAndBundleWatcher : bundleViewComponent;
    return build(environment, source);
}

/**
 * A component of the active revision. Never the draft's, nor that of a waiting update. Throws while the
 * app is paused.
 */
export function activeComponent(gate: WycoGate, appId: string, kind: ComponentName): BuiltComponent | null {
    const slot = gate.getApp(appId)?.slot;
    if (!slot) {
        return null;
    }

    refuseWhilePaused(slot);
    const bundle = slot.active?.files[kind]?.bundle;
    const key = slot.component(kind)?.key;
    return bundle !== undefined && key !== undefined ? { key, bundle } : null;
}
