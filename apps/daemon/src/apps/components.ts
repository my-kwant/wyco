import type { ApplicationManifest } from "@wyco/core";
import { bundleViewComponent, compileAndBundleWatcher, type BundleResult } from "../build/compiler.js";
import type { WycoGate } from "../gate/gate.js";
import type { BuiltComponent } from "./programs.js";
import type { ComponentName } from "./sessions.js";

/** Turns the source of a view or program into code that can run. */
export class ComponentBuilder {
    constructor(private readonly gate: WycoGate) {}

    build(kind: ComponentName, manifest: ApplicationManifest, source: string): Promise<BundleResult> {
        const build = kind === "watcher" ? compileAndBundleWatcher : bundleViewComponent;
        return build(manifest, this.gate.registry.descriptorsMap(), source);
    }

    /** A component of the active revision. Never the draft's, nor that of a waiting update. */
    async active(appId: string, kind: ComponentName): Promise<BuiltComponent | null> {
        const slot = this.gate.getApp(appId)?.slot;
        const active = slot?.active;
        const component = active?.files[kind];
        const key = slot?.component(kind)?.key;
        if (!active || !component || !key) {
            return null;
        }

        // Imported revisions were saved as source only, so they are built when first opened
        if (component.bundle === undefined) {
            const res = await this.build(kind, active.manifest, component.source);
            if (!res.ok || !res.code) {
                return null;
            }
            component.bundle = res.code;
        }
        return { key, bundle: component.bundle };
    }
}
