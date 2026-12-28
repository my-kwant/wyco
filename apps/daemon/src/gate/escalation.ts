import type { ApplicationManifest, CapabilityDescriptor, ComponentName } from "@wyco/core";
import { maxConfirmation } from "./difc.js";
import { isWiderTier } from "./tiers.js";

const COMPONENT_TITLE: Record<ComponentName, string> = {
    view: "view",
    watcher: "background program",
};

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

        const { used_by: prevUsers, ...prevTerms } = prevCap;
        const { used_by: nextUsers, ...nextTerms } = nextCap;
        for (const name of nextUsers) {
            if (!prevUsers.includes(name)) {
                reasons.push(`Lets the ${COMPONENT_TITLE[name]} use "${nextCap.id}"`);
            }
        }

        if (desc) {
            if (isWiderTier(desc, prevCap.tier, nextCap.tier)) {
                reasons.push(
                    `Widened disclosure tier on "${nextCap.id}" from "${prevCap.tier}" to "${nextCap.tier}"`,
                );
            }
            if (
                (desc.effect === "mutating" || desc.effect === "destructive") &&
                JSON.stringify(prevTerms) !== JSON.stringify(nextTerms)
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
        if (!previous.components[compName] && next.components[compName]) {
            reasons.push(`Added "${compName}" component`);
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
    const grant = manifest.capabilities.find(({ id }) => id === capabilityId);
    const users = (grant?.used_by ?? []).filter((name) => component === undefined || component === name);

    const { view, watcher } = manifest.components;
    const components: ApplicationManifest["components"] = {};
    if (view && users.includes("view")) {
        components.view = { ...view, allowed_streams: undefined };
    }
    if (watcher && users.includes("watcher")) {
        components.watcher = { ...watcher, output_schema: {} };
    }

    const isUsed = component === undefined || users.length > 0;
    return {
        ...manifest,
        capabilities: grant && isUsed ? [{ ...grant, used_by: users }] : [],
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
