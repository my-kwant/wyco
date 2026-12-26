import type { CapabilityDescriptor, DisclosureTierSpec } from "@wyco/core";

type Tiers = Pick<CapabilityDescriptor, "tiers" | "output_schema">;

/** True if every field of the second list is one of the first, or inside one. */
function coversFields(shown: string[], asked: string[]): boolean {
    const plain = (field: string) => field.replaceAll("[]", "");
    return asked.map(plain).every((field) =>
        shown.map(plain).some((outer) => field === outer || field.startsWith(`${outer}.`)),
    );
}

function covers(shown: DisclosureTierSpec, asked: DisclosureTierSpec, isList: boolean): boolean {
    if ("reduce" in shown) {
        switch (shown.reduce) {
            case "full":
                return true;
            case "count":
                return "reduce" in asked && asked.reduce !== "full";
            case "exists":
                return "reduce" in asked && asked.reduce === "exists";
        }
    }

    if ("fields" in asked) {
        return coversFields(shown.fields, asked.fields);
    }
    // A list keeps its length when its fields are chosen. An object's number of keys can be news
    return asked.reduce === "exists" || (asked.reduce === "count" && isList);
}

/**
 * Whether moving from one tier to another can show something new. It goes by what the tiers show,
 * and not by `tier_order`, which may only be the order in which someone wrote them.
 */
export function isWiderTier({ tiers, output_schema }: Tiers, from: string, to: string): boolean {
    if (from === to) {
        return false;
    }

    const [shown, asked] = [tiers[from], tiers[to]];
    return !shown || !asked || !covers(shown, asked, output_schema.type === "array");
}

/**
 * The source's order, with each tier it leaves out before the first wider one, such as those the
 * user defined. Names of tiers that do not exist are dropped.
 */
export function placeTiers(order: readonly string[], all: Tiers): string[] {
    const placed = [...new Set(order)].filter((tier) => Object.hasOwn(all.tiers, tier));
    for (const tier of Object.keys(all.tiers)) {
        if (placed.includes(tier)) {
            continue;
        }

        const wider = placed.findIndex((other) => isWiderTier(all, tier, other));
        placed.splice(wider === -1 ? placed.length : wider, 0, tier);
    }
    return placed;
}
