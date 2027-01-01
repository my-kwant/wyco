import { isDeepStrictEqual } from "node:util";
import type { AskReason, CapabilityLabel, JsonSchema, UnitManifest } from "@wyco/core";
import { runsPerCall } from "@wyco/core/shell";
import { CORE, type CapabilityRegistry, type SharedProgram } from "../sources/registry.js";
import { confirmationFor, reasonsToAsk } from "./difc.js";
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
    const { labels, tiers, inputConstraints, ...behaviour } = registry.settingsFor(
        use,
        use.assumed ?? use,
        use.declared,
    );
    const { user: _, ...limits } = use.input_limits;
    const { asks_when: _before, ...approved } = use;
    const current = registry.get(use.id)?.descriptor;
    // A tier that the user no longer defines goes on showing what was approved
    const shows = normalTier(tiers[use.tier] ?? use.declared.shows ?? use.shows);

    return {
        ...approved,
        ...behaviour,
        labels: [...labels].sort(),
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

export function readableBy(uses: Iterable<CapabilityUse>): Set<CapabilityLabel> {
    return new Set([...uses].flatMap(({ labels }) => labels));
}

/** The version of a unit that counts, or undefined if there is none. */
export type FindUnit = (id: string) => RecordedUnit | undefined;

/** Finds only the units that run once for each call to them. */
export function onlyPerCall(find: FindUnit): FindUnit {
    return (id) => {
        const unit = find(id);
        return unit && runsPerCall(unit.manifest) ? unit : undefined;
    };
}

/** A call that is made for a unit: by its own code, or in a run of another unit that it starts. */
export interface UnitCall {
    /** What the unit itself uses for it. */
    through: string;
    use: CapabilityUse;
    /** Why the user is asked before it, unless they switched that off. */
    reasons: AskReason[];
}

/**
 * All calls that can be made for a unit, also in the runs that it starts of those that `findRun` finds. Such
 * a run may hold what the unit can read, because its input could be made from that. `given` is what the unit
 * may hold itself in this way.
 */
export function callsOf(
    unit: RecordedUnit,
    registry: CapabilityRegistry,
    findRun: FindUnit,
    given: ReadonlySet<CapabilityLabel> = new Set(),
    path: readonly string[] = [],
): UnitCall[] {
    const access = accessInForce(unit, registry);
    const holds = new Set([...given, ...readableBy(access.values())]);
    return [...access].flatMap(([id, use]) => {
        // Updates that wait can make a circle, which is refused when the user allows them
        const run = path.includes(id) || use.start === false ? undefined : findRun(id);
        const inRun = run ? callsOf(run, registry, findRun, holds, [...path, id]) : [];
        return [
            { through: id, use, reasons: reasonsToAsk(use, holds, unit.manifest.uses[id]?.confirm) },
            ...inRun.map((call) => ({ ...call, through: id })),
        ];
    });
}

/** Whether a use changes something. A message to the user is an action too, but changes nothing for the others. */
export function isChange({ shape, source }: CapabilityUse): boolean {
    return shape === "action" && source !== CORE;
}

/** What can change once a unit runs: by itself, and in all that it starts. One entry for each capability. */
export function changesOf(unit: RecordedUnit, registry: CapabilityRegistry, findUnit: FindUnit): CapabilityUse[] {
    const uses = callsOf(unit, registry, findUnit).map(({ use }) => use);
    const changes = uses.filter(isChange);
    return [...new Map(changes.map((use) => [use.id, use])).values()];
}

/** What can change in each program that a unit may start, by the ID of the program. */
export function changesByStart(
    { access }: RecordedUnit,
    registry: CapabilityRegistry,
    findUnit: FindUnit,
): Map<string, CapabilityUse[]> {
    const startable = access.capabilities.filter(({ start }) => start);
    return new Map(
        startable.map(({ id }) => {
            const program = findUnit(id);
            return [id, program ? changesOf(program, registry, findUnit) : []];
        }),
    );
}

/** What sets a unit apart that has one run for all. Undefined for any other. */
export function programOf(
    unit: RecordedUnit,
    registry: CapabilityRegistry,
    findUnit: FindUnit,
): SharedProgram | undefined {
    const { manifest } = unit;
    return manifest.runs === "background" && !runsPerCall(manifest)
        ? { canChange: changesOf(unit, registry, findUnit).length > 0 }
        : undefined;
}

/**
 * What the user no longer wants to be asked about, as far as it still holds after a change: only where
 * both the calls and what could be a reason to ask are exactly the same.
 */
export function stillUnasked(
    unasked: readonly AskReason[],
    before: readonly UnitCall[],
    after: readonly UnitCall[],
): AskReason[] {
    const concerned = (calls: readonly UnitCall[], reason: AskReason) => {
        const isSource = ({ labels }: CapabilityUse) =>
            (reason === "sensitive" || reason === "untrusted") && labels.includes(reason);
        return calls
            .filter(({ use, reasons }) => isSource(use) || reasons.includes(reason))
            .map(({ through, use: { asks: _, optional: _mark, ...use } }) => [through, use]);
    };
    return unasked.filter((reason) => isDeepStrictEqual(concerned(before, reason), concerned(after, reason)));
}

/**
 * What every call goes by, and what the user is shown. A source that says less than before takes no
 * protection away. One that says more pauses the unit, so there is nothing to add to a call.
 */
export function accessInForce(unit: RecordedUnit, registry: CapabilityRegistry): Map<string, CapabilityUse> {
    const uses = [...approvedAccess(unit, registry).values()].map(({ returns: _, ...use }) => use);

    const readable = readableBy(uses);
    return new Map(
        uses.map((use) => [
            use.id,
            { ...use, asks: confirmationFor(use, readable, unit.manifest.uses[use.id]?.confirm) },
        ]),
    );
}
