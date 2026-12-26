import type { SubmitUpdateResult, WycoGate } from "../dist/exports.js";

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
    return gate.submitUpdate(appId, { parentId: record.active?.id ?? null, manifest, files });
}
