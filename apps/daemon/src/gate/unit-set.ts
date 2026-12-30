import type { UnitManifest } from "@wyco/core";
import type { CapabilityRegistry, FindCapability, RegisteredCapability } from "../sources/registry.js";
import {
    offerOf,
    resolveEnvironment,
    type CapabilityUse,
    type DescribedEnvironment,
} from "./environments.js";

type UsesOf = (unitId: string) => readonly string[];

/** What is wrong with one of several units. */
export class UnitError extends Error {
    constructor(
        readonly unitId: string,
        readonly reason: string,
    ) {
        super(`${unitId}: ${reason}`);
        this.name = "UnitError";
    }
}

/** Each of the units after those that it uses. */
export function usedFirst(unitIds: Iterable<string>, usesOf: UsesOf): string[] {
    const wanted = new Set(unitIds);
    const visited = new Set<string>();
    const sorted: string[] = [];
    const visit = (id: string) => {
        if (visited.has(id)) {
            return;
        }
        visited.add(id);
        usesOf(id).forEach(visit);
        if (wanted.has(id)) {
            sorted.push(id);
        }
    };
    wanted.forEach(visit);
    return sorted;
}

/** The way from a unit back to itself, or null if there is none. */
function circleFrom(unitId: string, usesOf: UsesOf): string[] | null {
    const visited = new Set<string>();
    const search = (id: string): string[] | null => {
        for (const used of usesOf(id)) {
            if (used === unitId) {
                return [id, used];
            }
            if (!visited.has(used)) {
                visited.add(used);
                const rest = search(used);
                if (rest) {
                    return [id, ...rest];
                }
            }
        }
        return null;
    };
    return search(unitId);
}

/** Throws if one of these units would use itself, however many others are in between. */
export function refuseCircles(unitIds: Iterable<string>, usesOf: UsesOf): void {
    for (const id of unitIds) {
        const circle = circleFrom(id, usesOf);
        if (circle) {
            throw new UnitError(id, `Units can't use each other in a circle: ${circle.join(" uses ")}`);
        }
    }
}

/** A unit in the form of a capability, for others to use. Undefined if it has no output. */
export function offeredBy(
    registry: CapabilityRegistry,
    unitId: string,
    manifest: UnitManifest,
    uses: readonly Pick<CapabilityUse, "labels">[],
): RegisteredCapability | undefined {
    const descriptor = offerOf(unitId, manifest, uses);
    return descriptor ? registry.describe(descriptor) : undefined;
}

/** The units outside a set, in the version that counts for it. */
export interface OtherUnits {
    find: FindCapability;
    manifestOf(unitId: string): UnitManifest | undefined;
}

/**
 * Units that change at the same time. What each may use is worked out with the new versions of the
 * others. Throws a `UnitError` if one uses something that is not available, or itself in a circle.
 */
export class UnitSet {
    /** In the order in which they can be put to use: each after those that it uses. */
    readonly environments = new Map<string, DescribedEnvironment>();
    private readonly offers = new Map<string, RegisteredCapability | undefined>();

    constructor(
        registry: CapabilityRegistry,
        private readonly others: OtherUnits,
        manifests: ReadonlyMap<string, UnitManifest>,
    ) {
        const usesOf = (id: string) => Object.keys((manifests.get(id) ?? others.manifestOf(id))?.uses ?? {});

        refuseCircles(manifests.keys(), usesOf);
        for (const id of usedFirst(manifests.keys(), usesOf)) {
            const manifest = manifests.get(id)!;
            let environment: DescribedEnvironment;
            try {
                environment = resolveEnvironment(manifest, this.find);
            } catch (err) {
                throw new UnitError(id, err instanceof Error ? err.message : String(err));
            }
            this.environments.set(id, environment);
            this.offers.set(id, offeredBy(registry, id, manifest, environment.capabilities));
        }
    }

    /** What there is to use once the set is in use. */
    readonly find: FindCapability = (id) => (this.offers.has(id) ? this.offers.get(id) : this.others.find(id));
}
