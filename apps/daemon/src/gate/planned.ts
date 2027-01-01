import { UnitManifestSchema, UnitPlanSchema, type UnitManifest } from "@wyco/core";
import { z } from "zod";
import { inWords, lineFor } from "../problems.js";
import type { FindCapability } from "../sources/registry.js";
import { withOnlyTiers } from "./environments.js";

const EmptySchema = z.object({}).strict();

/**
 * How agents write that a unit has no input or no output. Taken literally, such an input would make a
 * program run once for each call, and nobody could switch it on. `{ type: "object" }` is none of these: it
 * takes any object.
 */
const NothingSchema = z.union([
    z.null(),
    EmptySchema,
    z
        .object({
            type: z.literal("object"),
            properties: EmptySchema,
            required: z.tuple([]).optional(),
            additionalProperties: z.literal(false).optional(),
        })
        .strict(),
]);

const PlannedSchema = z.object({ input: z.unknown(), output: z.unknown() }).passthrough();

/** Reads what an agent plans at once: a manifest for each unit, which `readManifest` checks. */
export function readPlan(raw: unknown): Record<string, unknown> {
    return orSayWhatIsWrong(UnitPlanSchema.safeParse(raw)).units;
}

/** Reads the manifest that an agent planned. */
export function readManifest(raw: unknown, find: FindCapability): UnitManifest {
    return orSayWhatIsWrong(UnitManifestSchema.safeParse(withOnlyTiers(withoutNothing(raw), find)));
}

function orSayWhatIsWrong<T>(parsed: z.SafeParseReturnType<unknown, T>): T {
    if (!parsed.success) {
        throw new Error(inWords(parsed.error, lineForPlan));
    }
    return parsed.data;
}

function withoutNothing(raw: unknown): unknown {
    const plan = PlannedSchema.safeParse(raw);
    if (!plan.success) {
        return raw;
    }
    const { input, output, ...rest } = plan.data;
    const said = Object.entries({ input, output }).filter(([, value]) => !NothingSchema.safeParse(value).success);
    return { ...rest, ...Object.fromEntries(said) };
}

/** Agents often close a bracket too late, so that one capability ends up inside of another. */
function lineForPlan(issue: z.ZodIssue): string {
    const [key, usedId] = issue.path;
    if (issue.code === "unrecognized_keys" && key === "uses" && usedId !== undefined) {
        const misplaced = issue.keys.filter((name) => name.includes("."));
        if (misplaced.length > 0) {
            return `uses > ${usedId}: ${misplaced.join(" and ")} is inside of it, but belongs next to it in uses`;
        }
    }
    return lineFor(issue);
}
