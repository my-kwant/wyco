import {
    strictestAsksWhen,
    type AsksWhen,
    type CapabilityLabel,
    type CapabilityShape,
    type Grant,
    type JsonSchema,
    type RevisionRef,
    type UnitManifest,
} from "@wyco/core";
import { UNITS, type CapabilityRegistry, type FindCapability } from "../sources/registry.js";
import { canonicalJson, type AccessGrant } from "../units/revisions.js";
import { approvedAccess, type ApprovedUse, type RecordedUnit } from "./access.js";
import { maxConfirmation } from "./difc.js";
import { withoutWording } from "./environments.js";
import { showsMore } from "./tiers.js";

/** A version of a unit, and what it was or would be approved for, by capability ID. */
export interface ComparedUnit {
    manifest: UnitManifest;
    access: ReadonlyMap<string, ApprovedUse>;
}

const LABEL_MEANING: Record<CapabilityLabel, string> = {
    sensitive: "returning private data",
    untrusted: "returning text written by others",
    external: "sending its input outside this computer",
};

type Meaning = Pick<ApprovedUse, "id" | "source" | "shape" | "asks_when" | "labels">;

const SHAPE_NAME: Record<CapabilityShape, string> = {
    request: "a request",
    stream: "a stream",
    action: "an action",
};

const ASKS_WHEN: Record<AsksWhen, string> = {
    never: "never",
    tainted: "if text from outside could be behind it",
    always: "every time",
};

function changedShape(id: string, before: CapabilityShape, after: CapabilityShape): string {
    return `"${id}" is ${SHAPE_NAME[after]} now, and was ${SHAPE_NAME[before]}`;
}

function changedAsksWhen(id: string, before: AsksWhen, after: AsksWhen): string {
    return `When "${id}" asks you: ${ASKS_WHEN[after]}. Before: ${ASKS_WHEN[before]}`;
}

/** Whether an action turned out to only read, which is less than what the user approved. */
function isOnlyRead(before: Meaning, after: Meaning): boolean {
    return before.shape === "action" && after.shape === "request";
}

function isStricter(a: AsksWhen, b: AsksWhen): boolean {
    return a !== b && strictestAsksWhen(a, b) === a;
}

/** How a capability does something else, or more, than the user approved. */
function graverMeaning(before: Meaning, after: Meaning): string[] {
    const { id } = before;
    const reasons: string[] = [];

    if (before.source !== after.source) {
        reasons.push(`"${id}" comes from "${after.source}" now, and not from "${before.source}"`);
    }
    if (before.shape !== after.shape && !isOnlyRead(before, after)) {
        reasons.push(changedShape(id, before.shape, after.shape));
    }
    if (before.asks_when && after.asks_when && isStricter(after.asks_when, before.asks_when)) {
        reasons.push(changedAsksWhen(id, before.asks_when, after.asks_when));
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

    if (isOnlyRead(before, after)) {
        reasons.push(changedShape(id, before.shape, after.shape));
    }
    if (before.asks_when && after.asks_when && isStricter(before.asks_when, after.asks_when)) {
        reasons.push(changedAsksWhen(id, before.asks_when, after.asks_when));
    }
    // What an action can do is in its input
    if (after.shape === "action" && canonicalJson(before.input_schema) !== canonicalJson(after.input_schema)) {
        reasons.push(`"${id}" takes other input now`);
    }
    // Of a unit, wyco knows by itself what it can read, from what the user approved
    const lost = after.source === UNITS ? [] : before.labels.filter((l) => !after.labels.includes(l));
    for (const label of lost) {
        reasons.push(`"${id}" no longer counts as ${LABEL_MEANING[label]}`);
    }
    return reasons;
}

/**
 * Why a version of a unit can't go on as it was approved: what its sources say now that the user
 * never agreed to. Empty while it can. A source that is not connected says nothing, and one that says
 * less than before takes no protection away. Pass `find` to ask about something other than what is
 * in use now.
 */
export function changesAtSource(
    unit: RecordedUnit,
    registry: CapabilityRegistry,
    find: FindCapability = registry.get,
): string[] {
    return [...approvedAccess(unit, registry).values()].flatMap((approved) => {
        const current = find(approved.id);
        if (!current) {
            return registry.isConnected(approved.source) ? [`"${approved.id}" is not available`] : [];
        }

        const { descriptor, program } = current;
        const reasons = graverMeaning(approved, { ...descriptor, source: descriptor.server_id });
        if (program?.canChange && approved.start === undefined) {
            reasons.push(`"${approved.id}" can change something, and following it doesn't start it any more`);
        }
        // Its code was made for the old one. Other sources may add fields at any time
        const isOther = (schema: JsonSchema, before: JsonSchema) =>
            approved.source === UNITS && canonicalJson(withoutWording(schema)) !== canonicalJson(before);
        if (isOther(descriptor.input_schema, approved.input_schema)) {
            reasons.push(`"${approved.id}" takes something else now`);
        }
        if (isOther(descriptor.output_schema, approved.output_schema)) {
            reasons.push(`"${approved.id}" returns something else now`);
        }
        return reasons;
    });
}

/** Whether the unit can do without it says nothing about what it may do. */
const whatItAllows = ({ optional: _, ...grant }: Grant) => canonicalJson(grant);

/** Why an update needs a decision by the user. Empty if it asks for no more than was approved. */
export function escalationReasons(before: ComparedUnit, after: ComparedUnit): string[] {
    const { manifest: previous } = before;
    const { manifest: next } = after;
    const reasons: string[] = [];

    if (previous.runs !== next.runs) {
        reasons.push(
            next.runs === "background"
                ? "Runs in the background now, also when you don't look at it"
                : "Runs on the screen now",
        );
    }

    for (const [id, nextGrant] of Object.entries(next.uses)) {
        const prevGrant = previous.uses[id];
        const prevUse = before.access.get(id);
        const nextUse = after.access.get(id);

        if (!prevGrant || !prevUse || !nextUse) {
            reasons.push(`Added new capability "${id}"`);
            continue;
        }

        reasons.push(...changedMeaning(prevUse, nextUse));

        // For a tier that only counts, what is saved says nothing about what was counted
        if (showsMore(prevUse.shows, nextUse.shows, prevUse.returns ?? prevUse.output_schema)) {
            reasons.push(
                prevGrant.tier === nextGrant.tier
                    ? `The tier "${nextGrant.tier}" of "${id}" shows more now`
                    : `Widened disclosure tier on "${id}" from "${prevGrant.tier}" to "${nextGrant.tier}"`,
            );
        }
        if (nextUse.start && !prevUse.start) {
            reasons.push(`Can start "${id}" now`);
        }
        if (nextUse.shape === "action" && whatItAllows(prevGrant) !== whatItAllows(nextGrant)) {
            reasons.push(`Modified grant for the action "${id}"`);
        }

        const nextConfirm = nextGrant.confirm ?? "none";
        if (maxConfirmation(nextConfirm, prevGrant.confirm ?? "none") !== nextConfirm) {
            reasons.push(`Asks you less often before using "${id}"`);
        }
        if ((nextGrant.max_calls_per_minute ?? Infinity) > (prevGrant.max_calls_per_minute ?? Infinity)) {
            reasons.push(`Raised rate limit on "${id}"`);
        }
        if (
            canonicalJson(prevGrant.input_constraints ?? null) !==
            canonicalJson(nextGrant.input_constraints ?? null)
        ) {
            reasons.push(`Changed input_constraints on "${id}"`);
        }
    }

    // Having one, or none any more, is not a change to what others already get from it
    if (previous.output && next.output && canonicalJson(previous.output) !== canonicalJson(next.output)) {
        reasons.push("Returns something else to the units that use it");
    }
    return reasons;
}

/** Whether an update widened what a unit may do with one capability, by the rules that decide when to ask. */
function widensAccess(previous: ComparedUnit, next: ComparedUnit, id: string): boolean {
    const [before, after] = [previous, next].map(({ manifest: { purpose, uses }, access }) => ({
        manifest: { purpose, runs: "screen" as const, uses: uses[id] ? { [id]: uses[id] } : {} },
        access,
    }));
    return escalationReasons(before, after).length > 0;
}

/**
 * Which update gave a unit its access: this one where it widened it, and otherwise the one that had
 * given it before. `previous` is null for a unit that had no access yet. What is missing in its
 * `grants` is not known, and stays so until an update widens it.
 */
export function traceGrants(
    revision: RevisionRef,
    next: ComparedUnit,
    previous: { unit: ComparedUnit; grants: readonly AccessGrant[] } | null,
): AccessGrant[] {
    return Object.keys(next.manifest.uses).flatMap((id) =>
        !previous || widensAccess(previous.unit, next, id)
            ? [{ capability_id: id, ...revision }]
            : previous.grants.filter((grant) => grant.capability_id === id),
    );
}
