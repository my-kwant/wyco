import { isDeepStrictEqual } from "node:util";
import type { CapabilityLabel, JsonSchema, UnitManifest } from "@wyco/core";
import type { CapabilityRegistry } from "../sources/registry.js";
import { confirmationFor } from "./difc.js";
import { normalTier, type CapabilityUse, type Environment } from "./environments.js";

/** A version of a unit, with the saved record of what it may use. */
export interface RecordedUnit {
    manifest: UnitManifest;
    access: Environment;
}

export interface ApprovedUse extends CapabilityUse {
    /** All that the source returns, whatever the tier. Unknown while it is not connected. */
    returns?: JsonSchema;
}

/**
 * What a saved record allows, under the user's settings of today. Those are the user's own word, so
 * they apply to every unit, in either direction. What the source says today does not count.
 */
function approvedUse(use: CapabilityUse, registry: CapabilityRegistry): ApprovedUse {
    const { labels, effect, tiers, inputConstraints } = registry.settingsFor(
        use,
        use.assumed ?? use,
        use.declared,
    );
    const { user: _, ...limits } = use.input_limits;
    const current = registry.get(use.id)?.descriptor;
    // A tier that the user no longer defines goes on showing what was approved
    const shows = normalTier(tiers[use.tier] ?? use.declared.shows ?? use.shows);

    return {
        ...use,
        labels: [...labels].sort(),
        effect,
        shows,
        // Says nothing about a tier that the user has given another meaning since
        output_schema: isDeepStrictEqual(shows, use.shows) ? use.output_schema : {},
        input_limits: { ...limits, ...(inputConstraints ? { user: inputConstraints } : {}) },
        ...(current?.server_id === use.source ? { returns: current.output_schema } : {}),
    };
}

/** What a unit was approved for, by capability ID. Updates are compared by this. */
export function approvedAccess({ access }: RecordedUnit, registry: CapabilityRegistry): Map<string, ApprovedUse> {
    return new Map(access.capabilities.map((use) => [use.id, approvedUse(use, registry)]));
}

/**
 * What every call goes by, and what the user is shown. A source that says less than before takes no
 * protection away. One that says more pauses the unit, so there is nothing to add to a call.
 */
export function accessInForce(unit: RecordedUnit, registry: CapabilityRegistry): Map<string, CapabilityUse> {
    const uses = [...approvedAccess(unit, registry).values()].map(({ returns: _, ...use }) => use);

    const readable = new Set<CapabilityLabel>(uses.flatMap(({ labels }) => labels));
    return new Map(
        uses.map((use) => [
            use.id,
            { ...use, asks: confirmationFor(use, readable, unit.manifest.uses[use.id]?.confirm) },
        ]),
    );
}
