import crypto from "node:crypto";
import {
    CapabilityEffectSchema,
    CapabilityLabelSchema,
    CapabilityShapeSchema,
    ConfirmationModeSchema,
    DisclosureTierSpecSchema,
    JsonSchemaSchema,
    TaintLabelSchema,
    grantsOf,
    type ApplicationManifest,
    type ComponentName,
    type DisclosureTierSpec,
    type JsonSchema,
    type ManifestCapabilityGrant,
    type TaintLabel,
} from "@wyco/core";
import { z } from "zod";
import { canonicalJson, type EnvironmentIds } from "../apps/revisions.js";
import type { CapabilityRegistry, RegisteredCapability } from "../sources/registry.js";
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
        effect: CapabilityEffectSchema,
        tier: z.string().min(1),
        /** What the tier passed on when it was approved. The source may give its name to more. */
        shows: DisclosureTierSpecSchema,
        input_schema: JsonSchemaSchema,
        /** Only of what the tier passes on. */
        output_schema: JsonSchemaSchema,
        /** Checked one by one, on top of `input_schema`: the user's from `wyco.yaml`, and the app's. */
        input_limits: z
            .object({ user: JsonSchemaSchema.optional(), app: JsonSchemaSchema.optional() })
            .strict(),
        max_calls_per_minute: z.number().int().positive().optional(),
        /** `because` lists what the app may read, in any component, that makes this call ask. */
        asks: z
            .object({ mode: ConfirmationModeSchema, because: z.array(TaintLabelSchema) })
            .strict(),
        /** `labels` and `effect` before the user's settings. Missing when those changed neither. */
        assumed: z
            .object({ labels: z.array(CapabilityLabelSchema), effect: CapabilityEffectSchema })
            .strict()
            .optional(),
        /** What the source itself says. Anything else above is a setting of the user, or a guess. */
        declared: z
            .object({
                labels: z.array(CapabilityLabelSchema),
                effect: CapabilityEffectSchema.optional(),
                shows: DisclosureTierSpecSchema.optional(),
            })
            .strict(),
    })
    .strict();

export type CapabilityUse = z.infer<typeof CapabilityUseSchema>;

export const EnvironmentSchema = z
    .object({
        /** Goes up when the same content starts to mean something else. */
        format: z.literal(1),
        component: z.enum(["view", "watcher"]),
        /** Sorted by ID. */
        capabilities: z.array(CapabilityUseSchema),
        /** What it receives from other components, with the labels of all that those may read. */
        streams: z.array(
            z
                .object({
                    id: z.string().min(1),
                    schema: JsonSchemaSchema,
                    labels: z.array(TaintLabelSchema),
                })
                .strict(),
        ),
        props_schema: JsonSchemaSchema.optional(),
        output_schema: JsonSchemaSchema.optional(),
    })
    .strict();

/**
 * Everything that one component of an app may use, and what each of those things meant when it was
 * worked out. It names neither the app nor what only other components use, so apps can share one.
 * Sharing it shares no approval.
 */
export type Environment = z.infer<typeof EnvironmentSchema>;

/** Every component's, by its name. */
export type Environments = Partial<Record<ComponentName, Environment>>;

/** The same as agents read it: what the source and the author wrote about each part is still there. */
export interface DescribedEnvironment extends Environment {
    capabilities: Array<CapabilityUse & { description?: string }>;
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

/** What a grant means today, apart from what it asks, which depends on the rest of the app. */
function termsOf(
    { descriptor, assumed, declared, inputConstraints }: RegisteredCapability,
    grant: ManifestCapabilityGrant,
): Omit<CapabilityUse, "asks"> {
    if (!Object.hasOwn(descriptor.tiers, grant.tier)) {
        throw new Error(`Capability "${grant.id}" does not define disclosure tier "${grant.tier}"`);
    }

    const labels = sortedSet(descriptor.labels);
    const before = { labels: sortedSet(assumed.labels), effect: assumed.effect };
    const isSet = canonicalJson(before) !== canonicalJson({ labels, effect: descriptor.effect });

    const shows = descriptor.tiers[grant.tier];
    const declaredTier = Object.hasOwn(declared.tiers, grant.tier) && declared.tiers[grant.tier];
    return {
        id: grant.id,
        source: descriptor.server_id,
        shape: descriptor.shape,
        labels,
        effect: descriptor.effect,
        tier: grant.tier,
        shows: normalTier(shows),
        input_schema: descriptor.input_schema,
        output_schema: projectJsonSchema(descriptor.output_schema, shows),
        input_limits: {
            ...(inputConstraints ? { user: inputConstraints } : {}),
            ...(grant.input_constraints ? { app: grant.input_constraints } : {}),
        },
        ...(grant.max_calls_per_minute ? { max_calls_per_minute: grant.max_calls_per_minute } : {}),
        ...(isSet ? { assumed: before } : {}),
        declared: {
            labels: sortedSet(declared.labels),
            ...(declared.effect ? { effect: declared.effect } : {}),
            ...(declaredTier ? { shows: normalTier(declaredTier) } : {}),
        },
    };
}

const notOffered = (id: string) => `Capability "${id}" is not registered in the daemon`;

const PlannedGrantsSchema = z
    .object({ capabilities: z.array(z.object({ id: z.string() }).passthrough()) })
    .passthrough();

/**
 * Fills in the tier of each capability that has only one. Throws if an agent left out one where
 * there is a choice, and names all of them at once.
 */
export function withOnlyTiers(plan: unknown, registry: CapabilityRegistry): unknown {
    const parsed = PlannedGrantsSchema.safeParse(plan);
    if (!parsed.success) {
        // Not a manifest: its schema says what is wrong with it
        return plan;
    }

    const problems: string[] = [];
    const capabilities = parsed.data.capabilities.map((grant) => {
        if (grant.tier !== undefined) {
            return grant;
        }
        const descriptor = registry.get(grant.id)?.descriptor;
        const tier = descriptor && onlyTier(descriptor);
        if (!tier) {
            problems.push(descriptor ? askForTier(descriptor) : notOffered(grant.id));
        }
        return { ...grant, tier };
    });
    if (problems.length > 0) {
        throw new Error(problems.join("\n"));
    }
    return { ...parsed.data, capabilities };
}

/** Throws if an agent limited a capability's input so that no call could be made, and names them all. */
export function refuseImpossibleLimits(
    { capabilities }: ApplicationManifest,
    registry: CapabilityRegistry,
): void {
    const problems = capabilities.flatMap(({ id, input_constraints: limits }) => {
        const input = registry.get(id)?.descriptor.input_schema;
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

/**
 * Works out the Environment of each component from what the sources and `wyco.yaml` say now. Throws
 * if any capability of the app is not available: what a call asks depends on all of them.
 */
export function resolveEnvironments(
    manifest: ApplicationManifest,
    registry: CapabilityRegistry,
): Partial<Record<ComponentName, DescribedEnvironment>> {
    const found = manifest.capabilities.map((grant) => {
        const registered = registry.get(grant.id);
        if (!registered) {
            throw new Error(notOffered(grant.id));
        }
        const { description } = registered.descriptor;
        return { grant, terms: { ...termsOf(registered, grant), description } };
    });
    const readable = new Set(found.flatMap(({ terms }) => terms.labels));
    const uses = new Map(
        found.map(({ grant, terms }) => [
            grant.id,
            { ...terms, asks: confirmationFor(terms, readable, grant.confirm) },
        ]),
    );

    const usedBy = (component: ComponentName) =>
        sortedSet(grantsOf(manifest, component).map(({ id }) => id)).map((id) => uses.get(id)!);

    const { view, watcher } = manifest.components;
    const environments: Partial<Record<ComponentName, DescribedEnvironment>> = {};

    if (watcher) {
        environments.watcher = {
            format: 1,
            component: "watcher",
            capabilities: usedBy("watcher"),
            streams: [],
            output_schema: watcher.output_schema,
        };
    }

    if (view) {
        const readByProgram = usedBy("watcher").flatMap(({ labels }) => labels);
        const labels = sortedSet(
            readByProgram.filter((label): label is TaintLabel => label !== "external"),
        );
        const streams = watcher ? sortedSet(view.allowed_streams ?? []) : [];

        environments.view = {
            format: 1,
            component: "view",
            capabilities: usedBy("view"),
            streams: streams.map((id) => ({ id, schema: watcher!.output_schema, labels })),
            ...(view.props_schema ? { props_schema: view.props_schema } : {}),
        };
    }

    return environments;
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
    const { user, app } = use.input_limits;
    return {
        ...use,
        input_schema: withoutWording(use.input_schema),
        output_schema: withoutWording(use.output_schema),
        input_limits: {
            ...(user ? { user: withoutWording(user) } : {}),
            ...(app ? { app: withoutWording(app) } : {}),
        },
    };
}

/** What is saved with an update, and what the user approves. */
export function environmentToSave(environment: DescribedEnvironment): Environment {
    const { capabilities, streams, props_schema: props, output_schema: output, ...rest } = environment;
    return {
        ...rest,
        capabilities: capabilities.map(useToSave),
        streams: streams.map((stream) => ({ ...stream, schema: withoutWording(stream.schema) })),
        ...(props ? { props_schema: withoutWording(props) } : {}),
        ...(output ? { output_schema: withoutWording(output) } : {}),
    };
}

/** The same for every component. */
export function environmentsToSave(
    environments: Partial<Record<ComponentName, DescribedEnvironment>>,
): Environments {
    const saved: Environments = {};
    for (const environment of Object.values(environments)) {
        saved[environment.component] = environmentToSave(environment);
    }
    return saved;
}

/** The same for the same content, in any app, on any computer. */
export function environmentId(environment: unknown): string {
    const digest = crypto.createHash("sha256").update(canonicalJson(environment)).digest("hex");
    return `env_${digest}`;
}

export function environmentIds(environments: Environments): EnvironmentIds {
    return Object.fromEntries(
        Object.entries(environments).map(([name, environment]) => [name, environmentId(environment)]),
    );
}
