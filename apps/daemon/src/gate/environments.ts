import crypto from "node:crypto";
import {
    AsksWhenSchema,
    CapabilityLabelSchema,
    CapabilityShapeSchema,
    ConfirmationModeSchema,
    DisclosureTierSpecSchema,
    JsonSchemaSchema,
    TaintLabelSchema,
    UnitOutputSchema,
    type CapabilityDescriptor,
    type DisclosureTierSpec,
    type Grant,
    type JsonSchema,
    type UnitManifest,
} from "@wyco/core";
import { isAnsweredByWyco } from "@wyco/core/shell";
import { z } from "zod";
import {
    UNITS,
    type Assumed,
    type Declared,
    type FindCapability,
    type RegisteredCapability,
} from "../sources/registry.js";
import { canonicalJson } from "../units/revisions.js";
import { confirmationFor } from "./difc.js";
import { projectJsonSchema } from "./projector.js";
import { askForTier, onlyTier } from "./tiers.js";
import { neededButForbidden } from "./validator.js";

const CapabilityUseSchema = z
    .object({
        id: z.string().min(1),
        source: z.string().min(1),
        shape: CapabilityShapeSchema,
        labels: z.array(CapabilityLabelSchema),
        /** Only of an action. */
        asks_when: AsksWhenSchema.optional(),
        tier: z.string().min(1),
        /**
         * Only for a unit that has one run for all: whether it may be started, or else only read. Missing if
         * following it starts it, because that changed nothing when this was worked out.
         */
        start: z.boolean().optional(),
        /** The code was built to work without it. */
        optional: z.literal(true).optional(),
        /** What the tier passed on when it was approved. The source may give its name to more. */
        shows: DisclosureTierSpecSchema,
        input_schema: JsonSchemaSchema,
        /** Only of what the tier passes on. */
        output_schema: JsonSchemaSchema,
        /** Checked one by one, on top of `input_schema`: the user's from `wyco.yaml`, and the unit's. */
        input_limits: z
            .object({ user: JsonSchemaSchema.optional(), unit: JsonSchemaSchema.optional() })
            .strict(),
        max_calls_per_minute: z.number().int().positive().optional(),
        /** `because` lists what the unit may read that makes this call ask. */
        asks: z
            .object({ mode: ConfirmationModeSchema, because: z.array(TaintLabelSchema) })
            .strict(),
        /** The same three before the user's settings. Missing when those changed none of them. */
        assumed: z
            .object({
                labels: z.array(CapabilityLabelSchema),
                shape: CapabilityShapeSchema,
                asks_when: AsksWhenSchema.optional(),
            })
            .strict()
            .optional(),
        /** What the source itself says. Anything else above is a setting of the user, or a guess. */
        declared: z
            .object({
                labels: z.array(CapabilityLabelSchema),
                shape: CapabilityShapeSchema.optional(),
                asks_when: AsksWhenSchema.optional(),
                shows: DisclosureTierSpecSchema.optional(),
            })
            .strict(),
    })
    .strict();

export type CapabilityUse = z.infer<typeof CapabilityUseSchema>;

export const EnvironmentSchema = z
    .object({
        /** Goes up when the same content starts to mean something else. */
        format: z.literal(2),
        runs: z.enum(["screen", "background"]),
        /** Sorted by ID. Those of other units are among them. */
        capabilities: z.array(CapabilityUseSchema),
        input: JsonSchemaSchema.optional(),
        output: UnitOutputSchema.optional(),
    })
    .strict();

/**
 * Everything that a unit may use, and what each of those things meant when it was worked out. It
 * doesn't name the unit, so several can share one. Sharing it shares no approval.
 */
export type Environment = z.infer<typeof EnvironmentSchema>;

/** The same as agents read it: what the source and the author wrote about each part is still there. */
export interface DescribedEnvironment extends Environment {
    capabilities: Array<CapabilityUse & { description?: string }>;
    /** What this changes that only one app at a time may change. No part of the approval. */
    devices: ChangedDevice[];
}

export interface ChangedDevice {
    source: string;
    /** Such as "the light". */
    name: string;
}

const WORDING = new Set(["title", "description", "examples", "$comment"]);

/** Keywords of JSON Schema that hold a schema, or a list of them. */
const HOLDS_SCHEMAS = new Set([
    "additionalItems",
    "additionalProperties",
    "allOf",
    "anyOf",
    "contains",
    "else",
    "if",
    "items",
    "not",
    "oneOf",
    "prefixItems",
    "propertyNames",
    "then",
    "unevaluatedItems",
    "unevaluatedProperties",
]);

/** Keywords that hold schemas by name. The names are the source's own, such as "description". */
const HOLDS_NAMED_SCHEMAS = new Set([
    "$defs",
    "definitions",
    "dependencies",
    "dependentSchemas",
    "patternProperties",
    "properties",
]);

/** Keywords whose list means the same in any order. */
const HOLDS_SET = new Set(["enum", "required", "type"]);

function isSchema(value: unknown): value is JsonSchema {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sortedSet<T>(items: readonly T[]): T[] {
    const byContent = new Map(items.map((item) => [canonicalJson(item), item]));
    const sorted = [...byContent].sort(([a], [b]) => (a < b ? -1 : 1));
    return sorted.map(([, item]) => item);
}

/** A schema that is equal to another whenever both allow the same, as far as that is simple to tell. */
export function withoutWording(schema: JsonSchema): JsonSchema {
    const strip = (value: unknown) => (isSchema(value) ? withoutWording(value) : value);

    const out: JsonSchema = {};
    for (const [keyword, value] of Object.entries(schema)) {
        if (WORDING.has(keyword)) {
            continue;
        }

        if (HOLDS_NAMED_SCHEMAS.has(keyword) && isSchema(value)) {
            out[keyword] = Object.fromEntries(
                Object.entries(value).map(([name, named]) => [name, strip(named)]),
            );
        } else if (HOLDS_SCHEMAS.has(keyword)) {
            out[keyword] = Array.isArray(value) ? value.map(strip) : strip(value);
        } else if (HOLDS_SET.has(keyword) && Array.isArray(value)) {
            out[keyword] = sortedSet(value);
        } else {
            out[keyword] = value;
        }
    }
    return out;
}

export function normalTier(tier: DisclosureTierSpec): DisclosureTierSpec {
    return "fields" in tier ? { fields: sortedSet(tier.fields) } : tier;
}

/** Whether a grant allows to start a program. Undefined if following it does that, or if it is no program. */
function startOf({ descriptor, program }: RegisteredCapability, { start }: Grant): boolean | undefined {
    if (start !== undefined && !program) {
        throw new Error(`Leave "start" out of "${descriptor.id}". Only a background unit that has one run for all has it`);
    }
    return start ?? (program?.canChange ? false : undefined);
}

/** What decides about a call, without what is left out. */
function meaningOf<T extends Declared>({ labels, shape, asks_when: asksWhen }: T) {
    return {
        labels: sortedSet(labels),
        ...(shape ? { shape } : {}),
        ...(asksWhen ? { asks_when: asksWhen } : {}),
    } as Pick<T, keyof Assumed>;
}

/** What a grant means today, apart from what it asks, which depends on the rest of the unit. */
function termsOf(registered: RegisteredCapability, grant: Grant): Omit<CapabilityUse, "asks"> {
    const { descriptor, assumed, declared, inputConstraints } = registered;
    const { id } = descriptor;
    if (!Object.hasOwn(descriptor.tiers, grant.tier)) {
        throw new Error(`Capability "${id}" does not define disclosure tier "${grant.tier}"`);
    }
    const start = startOf(registered, grant);

    const meaning = meaningOf(descriptor);
    const before = meaningOf(assumed);
    const isSet = canonicalJson(before) !== canonicalJson(meaning);

    const shows = descriptor.tiers[grant.tier];
    const declaredTier = Object.hasOwn(declared.tiers, grant.tier) && declared.tiers[grant.tier];
    return {
        id,
        source: descriptor.server_id,
        ...meaning,
        tier: grant.tier,
        ...(start === undefined ? {} : { start }),
        ...(grant.optional ? { optional: true as const } : {}),
        shows: normalTier(shows),
        input_schema: descriptor.input_schema,
        output_schema: projectJsonSchema(descriptor.output_schema, shows),
        input_limits: {
            ...(inputConstraints ? { user: inputConstraints } : {}),
            ...(grant.input_constraints ? { unit: grant.input_constraints } : {}),
        },
        ...(grant.max_calls_per_minute ? { max_calls_per_minute: grant.max_calls_per_minute } : {}),
        ...(isSet ? { assumed: before } : {}),
        declared: {
            ...meaningOf(declared),
            ...(declaredTier ? { shows: normalTier(declaredTier) } : {}),
        },
    };
}

/** The ID of a capability starts with that of its source, and the ID of a unit has no dot. */
function isUnit(id: string): boolean {
    return !id.includes(".");
}

function notOffered(id: string): string {
    if (isAnsweredByWyco(id)) {
        return `Leave "${id}" out of uses. The declarations have what code can call besides that`;
    }
    return !isUnit(id)
        ? `Capability "${id}" is not registered in the daemon`
        : `No unit "${id}" can be used. Plan it with an output, and submit it before this unit or with it`;
}

/** All that a unit sends is meant for others already. */
const UNIT_TIER = "full";

const PlannedUsesSchema = z.object({ uses: z.record(z.object({}).passthrough()) }).passthrough();

/**
 * Fills in the tier of each capability that has only one. Throws if an agent left out one where
 * there is a choice, and names all of them at once.
 */
export function withOnlyTiers(plan: unknown, find: FindCapability): unknown {
    const parsed = PlannedUsesSchema.safeParse(plan);
    if (!parsed.success) {
        // Not a manifest: its schema says what is wrong with it
        return plan;
    }

    const problems: string[] = [];
    const uses = Object.entries(parsed.data.uses).map(([id, grant]) => {
        if (grant.tier !== undefined) {
            return [id, grant];
        }
        if (isUnit(id)) {
            // It may not be there yet
            return [id, { ...grant, tier: UNIT_TIER }];
        }
        const descriptor = find(id)?.descriptor;
        const tier = descriptor && onlyTier(descriptor);
        if (!tier) {
            problems.push(descriptor ? askForTier(descriptor) : notOffered(id));
        }
        return [id, { ...grant, tier }];
    });
    if (problems.length > 0) {
        throw new Error(problems.join("\n"));
    }
    return { ...parsed.data, uses: Object.fromEntries(uses) };
}

/** Throws if an agent limited a capability's input so that no call could be made, and names them all. */
export function refuseImpossibleLimits({ uses }: UnitManifest, find: FindCapability): void {
    const problems = Object.entries(uses).flatMap(([id, { input_constraints: limits }]) => {
        const input = find(id)?.descriptor.input_schema;
        const forbidden = input && limits ? neededButForbidden(input, limits) : [];
        const fields = forbidden.map((field) => `"${field}"`).join(", ");
        return forbidden.length > 0
            ? `input_constraints of "${id}" would refuse every call: they forbid ${fields}, which it needs. ` +
                  "Leave out additionalProperties, or list every field."
            : [];
    });
    if (problems.length > 0) {
        throw new Error(problems.join("\n"));
    }
}

/** What an agent reads about a capability in the declarations. The user only reads the description. */
function describeUse({ descriptor, device }: RegisteredCapability): string {
    const { description } = descriptor;
    return device && descriptor.shape === "action"
        ? `${description.replace(/\.?$/, ".")} Fails with NOT_IN_CONTROL while another app is using ${device.name}, or while the user has it locked.`
        : description;
}

/**
 * Works out the Environment of a unit from what the sources and `wyco.yaml` say now. Throws if
 * anything it uses is not available: what a call asks depends on all of it.
 */
export function resolveEnvironment(
    { runs, uses, input, output }: UnitManifest,
    find: FindCapability,
): DescribedEnvironment {
    const found = Object.entries(uses).map(([id, grant]) => {
        const registered = find(id);
        if (!registered) {
            throw new Error(notOffered(id));
        }
        const terms = { ...termsOf(registered, grant), description: describeUse(registered) };
        return { grant, terms, device: registered.descriptor.shape === "action" ? registered.device : undefined };
    });
    const readable = new Set(found.flatMap(({ terms }) => terms.labels));

    return {
        format: 2,
        runs,
        capabilities: found
            .map(({ grant, terms }) => ({ ...terms, asks: confirmationFor(terms, readable, grant.confirm) }))
            .sort((a, b) => (a.id < b.id ? -1 : 1)),
        devices: [...new Set(found.flatMap(({ device }) => device ?? []))].map(({ source, name }) => ({ source, name })),
        ...(input ? { input } : {}),
        ...(output ? { output } : {}),
    };
}

/**
 * What a unit offers to others: a read, with the labels of everything that it can read itself. Null if
 * it has no output.
 */
export function offerOf(
    id: string,
    { purpose, input, output }: UnitManifest,
    uses: readonly Pick<CapabilityUse, "labels">[],
): CapabilityDescriptor | null {
    if (!output) {
        return null;
    }
    return {
        id,
        server_id: UNITS,
        description: purpose,
        shape: output.shape,
        // Not `external`, and no action: wyco asks before its own calls, and nothing asks twice
        labels: sortedSet(uses.flatMap(({ labels }) => labels)).filter((label) => label !== "external"),
        input_schema: input ?? { type: "object", properties: {} },
        output_schema: output.schema,
        tiers: { [UNIT_TIER]: { reduce: "full" } },
        tier_order: [UNIT_TIER],
        attested: true,
    };
}

/** One module is generated for each source. */
export function usesBySource<T extends CapabilityUse>(uses: readonly T[]): Map<string, T[]> {
    const bySource = new Map<string, T[]>();
    for (const use of uses) {
        bySource.set(use.source, [...(bySource.get(use.source) ?? []), use]);
    }
    return bySource;
}

/** A use in the form it is saved in. Rewording it does not change that. */
function useToSave({ description: _, ...use }: DescribedEnvironment["capabilities"][number]): CapabilityUse {
    const { user, unit } = use.input_limits;
    return {
        ...use,
        input_schema: withoutWording(use.input_schema),
        output_schema: withoutWording(use.output_schema),
        input_limits: {
            ...(user ? { user: withoutWording(user) } : {}),
            ...(unit ? { unit: withoutWording(unit) } : {}),
        },
    };
}

/** What is saved with an update, and what the user approves. */
export function environmentToSave(environment: DescribedEnvironment): Environment {
    const { capabilities, devices: _, input, output, ...rest } = environment;
    return {
        ...rest,
        capabilities: capabilities.map(useToSave),
        ...(input ? { input: withoutWording(input) } : {}),
        ...(output ? { output: { ...output, schema: withoutWording(output.schema) } } : {}),
    };
}

/** The same for the same content, in any unit, on any computer. */
export function environmentId(environment: unknown): string {
    const digest = crypto.createHash("sha256").update(canonicalJson(environment)).digest("hex");
    return `env_${digest}`;
}
