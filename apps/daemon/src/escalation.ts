import type { ApplicationManifest, CapabilityDescriptor } from "@wyco/core";
import { maxConfirmation } from "./difc.js";

/**
 * Compares a newly proposed `wyco.json` against a previously approved frozen manifest
 * to detect any capability or scope escalation requiring re-approval.
 */
export function diffManifestEscalation(
    previous: ApplicationManifest,
    next: ApplicationManifest,
    registry: ReadonlyMap<string, CapabilityDescriptor>,
): string[] {
    const reasons: string[] = [];
    const prevCaps = new Map(previous.capabilities.map((c) => [c.id, c]));

    for (const nextCap of next.capabilities) {
        const prevCap = prevCaps.get(nextCap.id);
        const desc = registry.get(nextCap.id);

        if (!prevCap) {
            reasons.push(`Added new capability "${nextCap.id}"`);
            continue;
        }

        if (desc) {
            const prevIdx = desc.tier_order.indexOf(prevCap.tier);
            const nextIdx = desc.tier_order.indexOf(nextCap.tier);
            if (nextIdx > prevIdx) {
                reasons.push(
                    `Widened disclosure tier on "${nextCap.id}" from "${prevCap.tier}" to "${nextCap.tier}"`,
                );
            }
            if (
                (desc.effect === "mutating" || desc.effect === "destructive") &&
                JSON.stringify(prevCap) !== JSON.stringify(nextCap)
            ) {
                reasons.push(`Modified grant for ${desc.effect} capability "${nextCap.id}"`);
            }
        }

        const prevConfirm = prevCap.confirm ?? "none";
        const nextConfirm = nextCap.confirm ?? "none";
        if (maxConfirmation(nextConfirm, prevConfirm) !== nextConfirm) {
            reasons.push(`Asks you less often before using "${nextCap.id}"`);
        }

        if (
            nextCap.max_calls_per_minute !== prevCap.max_calls_per_minute &&
            (nextCap.max_calls_per_minute === undefined ||
                (prevCap.max_calls_per_minute !== undefined &&
                    nextCap.max_calls_per_minute > prevCap.max_calls_per_minute))
        ) {
            reasons.push(`Raised rate limit on "${nextCap.id}"`);
        }

        if (
            JSON.stringify(prevCap.input_constraints ?? null) !==
            JSON.stringify(nextCap.input_constraints ?? null)
        ) {
            reasons.push(`Changed input_constraints on "${nextCap.id}"`);
        }
    }

    for (const compName of ["view", "watcher"] as const) {
        const prevComp = previous.components[compName];
        const nextComp = next.components[compName];
        if (!prevComp && nextComp) {
            reasons.push(`Added "${compName}" component`);
            continue;
        }
        if (prevComp && nextComp) {
            const prevAllowed = new Set(prevComp.allowed_capabilities);
            for (const capId of nextComp.allowed_capabilities) {
                if (!prevAllowed.has(capId)) {
                    reasons.push(`Expanded ${compName}.allowed_capabilities with "${capId}"`);
                }
            }
        }
    }

    const prevView = previous.components.view;
    const nextView = next.components.view;
    if (prevView && nextView) {
        const prevStreams = new Set(prevView.allowed_streams);
        for (const streamId of nextView.allowed_streams ?? []) {
            if (!prevStreams.has(streamId)) {
                reasons.push(`Expanded view.allowed_streams with "${streamId}"`);
            }
        }
    }

    // Removing the program, or adding one, is not a change to what an existing one may output
    const prevWatcher = previous.components.watcher;
    const nextWatcher = next.components.watcher;
    if (
        prevWatcher &&
        nextWatcher &&
        JSON.stringify(prevWatcher.output_schema) !== JSON.stringify(nextWatcher.output_schema)
    ) {
        reasons.push("Changed watcher.output_schema");
    }

    return reasons;
}

/** A manifest reduced to one capability, and to the components (or the one component) that use it. */
function onlyAccess(
    manifest: ApplicationManifest,
    capabilityId: string,
    component?: string,
): ApplicationManifest {
    const { view, watcher } = manifest.components;
    const uses = (name: string, allowed: readonly string[] | undefined) =>
        (component === undefined || component === name) && allowed?.includes(capabilityId);

    const components: ApplicationManifest["components"] = {};
    if (view && uses("view", view.allowed_capabilities)) {
        components.view = { ...view, allowed_capabilities: [capabilityId], allowed_streams: undefined };
    }
    if (watcher && uses("watcher", watcher.allowed_capabilities)) {
        components.watcher = { ...watcher, allowed_capabilities: [capabilityId], output_schema: {} };
    }

    const isUsed = component === undefined || Object.keys(components).length > 0;
    return {
        ...manifest,
        capabilities: manifest.capabilities.filter((grant) => isUsed && grant.id === capabilityId),
        components,
    };
}

/** Whether an update widened the access to one capability, by the rules that decide when to ask. */
export function widensAccess(
    previous: ApplicationManifest,
    next: ApplicationManifest,
    registry: ReadonlyMap<string, CapabilityDescriptor>,
    capabilityId: string,
    component?: string,
): boolean {
    const [before, after] = [previous, next].map((m) => onlyAccess(m, capabilityId, component));
    return diffManifestEscalation(before, after, registry).length > 0;
}
