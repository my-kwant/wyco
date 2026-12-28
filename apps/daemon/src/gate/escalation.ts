import type { ApplicationManifest, CapabilityLabel, ComponentName, RevisionRef } from "@wyco/core";
import { canonicalJson, type AccessGrant } from "../apps/revisions.js";
import { strictestEffect, type CapabilityRegistry } from "../sources/registry.js";
import { approvedAccess, type ApprovedUse, type RecordedApp } from "./access.js";
import { maxConfirmation } from "./difc.js";
import { showsMore } from "./tiers.js";

/** A version of an app, and what it was or would be approved for, by capability ID. */
export interface ComparedApp {
    manifest: ApplicationManifest;
    access: ReadonlyMap<string, ApprovedUse>;
}

const COMPONENT_TITLE: Record<ComponentName, string> = {
    view: "view",
    watcher: "background program",
};

const LABEL_MEANING: Record<CapabilityLabel, string> = {
    sensitive: "returning private data",
    untrusted: "returning text written by others",
    external: "sending its input outside this computer",
};

type Meaning = Pick<ApprovedUse, "id" | "source" | "shape" | "effect" | "labels">;

/** How a capability does something else, or more, than the user approved. */
function graverMeaning(before: Meaning, after: Meaning): string[] {
    const { id } = before;
    const reasons: string[] = [];

    if (before.source !== after.source) {
        reasons.push(`"${id}" comes from "${after.source}" now, and not from "${before.source}"`);
    }
    if (before.shape !== after.shape) {
        reasons.push(`"${id}" is a "${after.shape}" now, and was a "${before.shape}"`);
    }
    if (strictestEffect(before.effect, after.effect) !== before.effect) {
        reasons.push(`The effect of "${id}" is "${after.effect}" now, and was "${before.effect}"`);
    }
    for (const label of after.labels.filter((l) => !before.labels.includes(l))) {
        reasons.push(`"${id}" now counts as ${LABEL_MEANING[label]}`);
    }
    return reasons;
}

/**
 * How one capability means something else than when it was approved, because its source changed. An
 * update takes that over, so without asking it could drop a protection that the user relied on.
 */
function changedMeaning(before: ApprovedUse, after: ApprovedUse): string[] {
    const { id } = after;
    const reasons = graverMeaning(before, after);

    if (strictestEffect(before.effect, after.effect) !== after.effect) {
        reasons.push(`The effect of "${id}" is "${after.effect}" now, and was "${before.effect}"`);
    }
    // What a call that changes something can do is in its input
    if (after.effect !== "none" && canonicalJson(before.input_schema) !== canonicalJson(after.input_schema)) {
        reasons.push(`"${id}" takes other input now`);
    }
    for (const label of before.labels.filter((l) => !after.labels.includes(l))) {
        reasons.push(`"${id}" no longer counts as ${LABEL_MEANING[label]}`);
    }
    return reasons;
}

/**
 * Why a version of an app can't go on as it was approved: what its sources say now that the user
 * never agreed to. Empty while it can. A source that is not connected says nothing, and one that says
 * less than before takes no protection away.
 */
export function changesAtSource(app: RecordedApp, registry: CapabilityRegistry): string[] {
    return [...approvedAccess(app, registry).values()].flatMap((approved) => {
        const current = registry.get(approved.id)?.descriptor;
        if (current) {
            return graverMeaning(approved, { ...current, source: current.server_id });
        }
        const isGone = registry.isConnected(approved.source);
        return isGone ? [`"${approved.source}" no longer offers "${approved.id}"`] : [];
    });
}

/** Why an update needs a decision by the user. Empty if it asks for no more than was approved. */
export function diffManifestEscalation(before: ComparedApp, after: ComparedApp): string[] {
    const { manifest: previous } = before;
    const { manifest: next } = after;
    const reasons: string[] = [];
    const prevCaps = new Map(previous.capabilities.map((c) => [c.id, c]));

    for (const nextCap of next.capabilities) {
        const prevCap = prevCaps.get(nextCap.id);
        const prevUse = before.access.get(nextCap.id);
        const nextUse = after.access.get(nextCap.id);

        if (!prevCap || !prevUse || !nextUse) {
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

        reasons.push(...changedMeaning(prevUse, nextUse));

        // For a tier that only counts, what is saved says nothing about what was counted
        if (showsMore(prevUse.shows, nextUse.shows, prevUse.returns ?? prevUse.output_schema)) {
            reasons.push(
                prevCap.tier === nextCap.tier
                    ? `The tier "${nextCap.tier}" of "${nextCap.id}" shows more now`
                    : `Widened disclosure tier on "${nextCap.id}" from "${prevCap.tier}" to "${nextCap.tier}"`,
            );
        }
        if (nextUse.effect !== "none" && JSON.stringify(prevTerms) !== JSON.stringify(nextTerms)) {
            reasons.push(`Modified grant for ${nextUse.effect} capability "${nextCap.id}"`);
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

/**
 * Whether an update widened what one component may do with a capability, by the rules that decide when
 * to ask.
 */
function widensAccess(
    previous: ComparedApp,
    next: ComparedApp,
    capabilityId: string,
    component: ComponentName,
): boolean {
    const [before, after] = [previous, next].map(({ manifest, access }) => {
        const capabilities = manifest.capabilities
            .filter(({ id, used_by: users }) => id === capabilityId && users.includes(component))
            .map((grant) => ({ ...grant, used_by: [component] }));
        return { manifest: { ...manifest, capabilities, components: {} }, access };
    });
    return diffManifestEscalation(before, after).length > 0;
}

/**
 * Which update gave each component its access: this one where it widened it, and otherwise the one that
 * had given it before. `previous` is null for an app that had no access yet. What is missing in its
 * `grants` is not known, and stays so until an update widens it.
 */
export function traceGrants(
    revision: RevisionRef,
    next: ComparedApp,
    previous: { app: ComparedApp; grants: readonly AccessGrant[] } | null,
): AccessGrant[] {
    const uses = next.manifest.capabilities.flatMap(({ id, used_by: users }) =>
        users.map((component) => ({ component, capability_id: id })),
    );
    return uses.flatMap((use) => {
        const { component, capability_id: id } = use;
        if (!previous || widensAccess(previous.app, next, id, component)) {
            return [{ ...use, ...revision }];
        }
        return previous.grants.filter((g) => g.component === component && g.capability_id === id);
    });
}
