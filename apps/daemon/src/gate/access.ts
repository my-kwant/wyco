import type { ApplicationManifest, CapabilityLabel, JsonSchema } from "@wyco/core";
import { strictestEffect, type CapabilityRegistry } from "../sources/registry.js";
import { confirmationForApp } from "./difc.js";
import type { CapabilityUse, Environments } from "./environments.js";

/** A version of an app, with the saved record of what each of its components may use. */
export interface RecordedApp {
    manifest: ApplicationManifest;
    access: Environments;
}

export interface ApprovedUse extends CapabilityUse {
    /** All that the source returns, whatever the tier. Unknown while it is not connected. */
    returns?: JsonSchema;
}

/**
 * What a saved record allows, under the user's settings of today. Those are the user's own word, so
 * they apply to every app, in either direction. What the source says today does not count.
 */
function approvedUse(use: CapabilityUse, registry: CapabilityRegistry): ApprovedUse {
    const { labels, effect, tiers, inputConstraints } = registry.settingsFor(
        use,
        use.assumed ?? use,
        use.declared,
    );
    const { user: _, ...limits } = use.input_limits;
    const current = registry.get(use.id)?.descriptor;

    return {
        ...use,
        labels: [...labels].sort(),
        effect,
        // A tier that the user no longer defines goes on showing what was approved
        shows: tiers[use.tier] ?? use.declared.shows ?? use.shows,
        input_limits: { ...limits, ...(inputConstraints ? { user: inputConstraints } : {}) },
        ...(current?.server_id === use.source ? { returns: current.output_schema } : {}),
    };
}

/** What an app was approved for, by capability ID. Updates are compared by this. */
export function approvedAccess(app: RecordedApp, registry: CapabilityRegistry): Map<string, ApprovedUse> {
    const uses = Object.values(app.access).flatMap(({ capabilities }) => capabilities);
    return new Map(uses.map((use) => [use.id, approvedUse(use, registry)]));
}

/**
 * What every call goes by, and what the user is shown: what was approved, and also what the source
 * has become stricter about since. A source that says less than before takes no protection away.
 */
export function accessInForce(app: RecordedApp, registry: CapabilityRegistry): Map<string, CapabilityUse> {
    const uses = [...approvedAccess(app, registry).values()].map(({ returns: _, ...use }) => {
        const current = registry.get(use.id)?.descriptor;
        if (!current) {
            return use;
        }
        return {
            ...use,
            labels: [...new Set([...use.labels, ...current.labels])].sort(),
            effect: strictestEffect(use.effect, current.effect),
        };
    });

    const readable = new Set<CapabilityLabel>(uses.flatMap(({ labels }) => labels));
    const wanted = new Map(app.manifest.capabilities.map(({ id, confirm }) => [id, confirm]));
    return new Map(
        uses.map((use) => [
            use.id,
            { ...use, asks: confirmationForApp(use, readable, wanted.get(use.id)) },
        ]),
    );
}
