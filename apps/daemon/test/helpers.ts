import type { ApplicationManifest, ComponentName, ConfirmationMode } from "@wyco/core";
import {
    CapabilityRegistry,
    environmentIds,
    environmentsToSave,
    resolveEnvironments,
    type DescribedEnvironment,
    type SubmitUpdateResult,
    type WycoGate,
} from "../dist/exports.js";

/** Finishes a planned app with stand-in code, for tests that never open or run it. */
export function submitStub(gate: WycoGate, appId: string): SubmitUpdateResult {
    const record = gate.getApp(appId);
    if (!record) {
        throw new Error(`"${appId}" was not planned`);
    }

    const manifest = record.plannedManifest;
    const files = Object.fromEntries(
        Object.keys(manifest.components).map((name) => [name, { source: "// stub", bundle: "// stub" }]),
    );
    const environments = builtNow(manifest, gate.registry);
    return gate.submitUpdate(appId, { parentId: record.active?.id ?? null, manifest, files, environments });
}

/** What the code of an update was built against, if it was built now. */
export function builtNow(manifest: ApplicationManifest, registry: CapabilityRegistry) {
    return environmentIds(environmentsToSave(resolveEnvironments(manifest, registry)));
}

/** What one component may use, as it would be worked out for a plan now. */
export function environmentOf(
    manifest: ApplicationManifest,
    component: ComponentName,
    registry = new CapabilityRegistry(),
): DescribedEnvironment {
    const environment = resolveEnvironments(manifest, registry)[component];
    if (!environment) {
        throw new Error(`The app has no ${component}`);
    }
    return environment;
}

/** What each call of an app would ask, by capability ID. */
export function asksOf(
    manifest: ApplicationManifest,
    registry: CapabilityRegistry,
): Record<string, ConfirmationMode> {
    const uses = Object.values(resolveEnvironments(manifest, registry)).flatMap((e) => e.capabilities);
    return Object.fromEntries(uses.map(({ id, asks }) => [id, asks.mode]));
}
