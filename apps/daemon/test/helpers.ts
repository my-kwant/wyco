import { UnitManifestSchema, type ConfirmationMode, type Grant, type UnitManifest } from "@wyco/core";
import {
    CapabilityRegistry,
    environmentId,
    environmentToSave,
    resolveEnvironment,
    type DescribedEnvironment,
    type SubmitUpdateResult,
    type WycoGate,
} from "../dist/exports.js";

export type Units = Record<string, UnitManifest>;
/** What a unit may use, by ID. The tier is "full" where none is given. */
export type Uses = Record<string, Partial<Grant>>;

export const TEXT = { type: "object", properties: { text: { type: "string" } }, additionalProperties: false };

const withTiers = (uses: Uses) =>
    Object.fromEntries(Object.entries(uses).map(([id, grant]) => [id, { tier: "full", ...grant }]));

export function view(uses: Uses = {}, over: Partial<UnitManifest> = {}): UnitManifest {
    return UnitManifestSchema.parse({ purpose: "Show it", runs: "screen", uses: withTiers(uses), ...over });
}

/** A program that others can use. */
export function program(uses: Uses = {}, over: Partial<UnitManifest> = {}): UnitManifest {
    return UnitManifestSchema.parse({
        purpose: "Watch it",
        runs: "background",
        uses: withTiers(uses),
        output: { shape: "stream", schema: TEXT },
        ...over,
    });
}

/** Plans units and submits stand-in code for them, for tests that never open or run them. */
export function submit(gate: WycoGate, units: Units, source = "// stub"): Record<string, SubmitUpdateResult> {
    gate.planUnits({ units });
    return submitPlanned(gate, Object.keys(units), source);
}

export function submitPlanned(
    gate: WycoGate,
    unitIds: string[],
    source = "// stub",
): Record<string, SubmitUpdateResult> {
    const manifests = new Map(unitIds.map((id) => [id, gate.getUnit(id)!.plannedManifest]));
    const { environments } = gate.unitSet(manifests);
    const proposals = unitIds.map((id) => {
        const manifest = manifests.get(id)!;
        const parentId = gate.getUnit(id)!.active?.id ?? null;
        const environment = environmentId(environmentToSave(environments.get(id)!));
        return [id, { parentId, manifest, code: { source, bundle: source }, environment }] as const;
    });
    return Object.fromEntries(gate.submitUpdates(new Map(proposals)));
}

/** The same, and the user allows whatever waits for them. */
export function install(gate: WycoGate, units: Units, source?: string): Record<string, SubmitUpdateResult> {
    const results = submit(gate, units, source);
    for (const id of Object.keys(units)) {
        if (gate.getUnit(id)!.waiting) {
            gate.approveUnit(id);
        }
    }
    return results;
}

/** What a unit may use, as it would be worked out for a plan now. */
export function environmentOf(manifest: UnitManifest, registry = new CapabilityRegistry()): DescribedEnvironment {
    return resolveEnvironment(manifest, registry.get);
}

/** What each call of a unit would ask, by capability ID. */
export function asksOf(manifest: UnitManifest, registry: CapabilityRegistry): Record<string, ConfirmationMode> {
    return Object.fromEntries(environmentOf(manifest, registry).capabilities.map(({ id, asks }) => [id, asks.mode]));
}
