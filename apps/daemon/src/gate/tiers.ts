import type { CapabilityDescriptor, DisclosureTierSpec, JsonSchema } from "@wyco/core";
import { parseFieldPath } from "./projector.js";

type Tiers = Pick<CapabilityDescriptor, "tiers" | "output_schema">;

const REDUCED_TO = {
    exists: "whether there is anything",
    count: "how many there are",
    full: "everything",
};

/** The tier of a capability that has only one, and so leaves an agent nothing to choose. */
export function onlyTier({ tier_order }: CapabilityDescriptor): string | undefined {
    return tier_order.length === 1 ? tier_order[0] : undefined;
}

/**
 * What an agent is told if it named no tier and there is a choice. It says what each one shows,
 * because `tier_order` may only be the order in which someone wrote them.
 */
export function askForTier({ id, tiers, tier_order }: CapabilityDescriptor): string {
    const offered = tier_order.map((tier) => {
        const spec = tiers[tier];
        return `"${tier}" (${"fields" in spec ? spec.fields.join(", ") : REDUCED_TO[spec.reduce]})`;
    });
    return `Name a tier for "${id}", the narrowest with the fields you need: ${offered.join(", ")}.`;
}

/** True if a schema allows only these types. One that names no type allows any. */
function isOnly(schema: JsonSchema, ...types: string[]): boolean {
    const allowed: unknown[] = [schema.type].flat();
    return allowed.length > 0 && allowed.every((type) => types.includes(String(type)));
}

/** Whether one field shows all of another. Unlike `a`, `a[]` shows nothing if `a` is not a list. */
function coversField(shown: string, asked: string): boolean {
    const outer = parseFieldPath(shown);
    const inner = parseFieldPath(asked);
    return (
        outer.length > 0 &&
        outer.every(({ key, isArray }, i) => inner[i]?.key === key && (inner[i].isArray || !isArray))
    );
}

/**
 * True only if two values that look the same under `shown` always look the same under `asked`. When
 * that is not certain, it is false, and the user is asked.
 */
function covers(shown: DisclosureTierSpec, asked: DisclosureTierSpec, output: JsonSchema): boolean {
    if ("fields" in asked) {
        if ("fields" in shown) {
            return asked.fields.every((field) => shown.fields.some((outer) => coversField(outer, field)));
        }
        return shown.reduce === "full";
    }

    if ("fields" in shown) {
        // A list keeps its length when its fields are chosen. An object may have keys that are not
        return asked.reduce !== "full" && isOnly(output, "array", "null");
    }
    if (shown.reduce === "full" || shown.reduce === asked.reduce) {
        return true;
    }

    // A plain value counts as 1 whether it is yes or no, so there "exists" says more than "count"
    const isCountToExists = shown.reduce === "count" && asked.reduce === "exists";
    return isCountToExists && isOnly(output, "array", "object", "null");
}

/**
 * Whether one tier can show something that another doesn't. It goes by what the tiers show, and not
 * by `tier_order`, which may only be the order in which someone wrote them.
 */
export function showsMore(
    shown: DisclosureTierSpec,
    asked: DisclosureTierSpec,
    output: JsonSchema,
): boolean {
    return !covers(shown, asked, output);
}

const LISTED_FIRST = ["exists", "count", "fields", "full"];

/**
 * Whether to list one tier before another, and so offer it first. Only a matter of order: two tiers
 * can each show something that the other doesn't.
 */
function isListedBefore(all: Tiers, tier: string, other: string): boolean {
    const [place, otherPlace] = [all.tiers[tier], all.tiers[other]].map((spec) =>
        LISTED_FIRST.indexOf("reduce" in spec ? spec.reduce : "fields"),
    );
    return place === otherPlace
        ? showsMore(all.tiers[tier], all.tiers[other], all.output_schema)
        : place < otherPlace;
}

/**
 * The source's order, with each tier it leaves out, such as those the user defined, before the
 * first one that shows more. Names of tiers that do not exist are dropped.
 */
export function placeTiers(order: readonly string[], all: Tiers): string[] {
    const placed = [...new Set(order)].filter((tier) => Object.hasOwn(all.tiers, tier));
    for (const tier of Object.keys(all.tiers)) {
        if (placed.includes(tier)) {
            continue;
        }

        const next = placed.findIndex((other) => isListedBefore(all, tier, other));
        placed.splice(next === -1 ? placed.length : next, 0, tier);
    }
    return placed;
}
