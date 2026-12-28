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
import { canonicalJson } from "../apps/revisions.js";
import type { CapabilityRegistry, RegisteredCapability } from "../sources/registry.js";
import { confirmationForApp } from "./difc.js";
import { projectJsonSchema } from "./projector.js";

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

function normalTier(tier: DisclosureTierSpec): DisclosureTierSpec {
    return "fields" in tier ? { fields: sortedSet(tier.fields) } : tier;
}

/** What a grant means today, apart from what it asks, which depends on the rest of the app. */
function termsOf(
    { descriptor, declared, inputConstraints }: RegisteredCapability,
    grant: ManifestCapabilityGrant,
): Omit<CapabilityUse, "asks"> {
    if (!Object.hasOwn(descriptor.tiers, grant.tier)) {
        throw new Error(`Capability "${grant.id}" does not define tier "${grant.tier}"`);
    }

    const shows = descriptor.tiers[grant.tier];
    const declaredTier = Object.hasOwn(declared.tiers, grant.tier) && declared.tiers[grant.tier];
    return {
        id: grant.id,
        source: descriptor.server_id,
        shape: descriptor.shape,
        labels: sortedSet(descriptor.labels),
        effect: descriptor.effect,
        tier: grant.tier,
        shows: normalTier(shows),
        input_schema: withoutWording(descriptor.input_schema),
        output_schema: withoutWording(projectJsonSchema(descriptor.output_schema, shows)),
        input_limits: {
            ...(inputConstraints ? { user: withoutWording(inputConstraints) } : {}),
            ...(grant.input_constraints ? { app: withoutWording(grant.input_constraints) } : {}),
        },
        ...(grant.max_calls_per_minute ? { max_calls_per_minute: grant.max_calls_per_minute } : {}),
        declared: {
            labels: sortedSet(declared.labels),
            ...(declared.effect ? { effect: declared.effect } : {}),
            ...(declaredTier ? { shows: normalTier(declaredTier) } : {}),
        },
    };
}

/**
 * Works out the Environment of each component from what the sources and `wyco.yaml` say now. Throws
 * if any capability of the app is not available: what a call asks depends on all of them.
 */
export function resolveEnvironments(
    manifest: ApplicationManifest,
    registry: CapabilityRegistry,
): Partial<Record<ComponentName, Environment>> {
    const descriptors = registry.descriptorsMap();
    const uses = new Map<string, CapabilityUse>();
    for (const grant of manifest.capabilities) {
        const registered = registry.get(grant.id);
        if (!registered) {
            throw new Error(`Capability "${grant.id}" is not available`);
        }

        const asks = confirmationForApp(manifest, registered.descriptor, grant, descriptors);
        uses.set(grant.id, { ...termsOf(registered, grant), asks });
    }

    const usedBy = (component: ComponentName) =>
        sortedSet(grantsOf(manifest, component).map(({ id }) => id)).map((id) => uses.get(id)!);

    const { view, watcher } = manifest.components;
    const environments: Partial<Record<ComponentName, Environment>> = {};

    if (watcher) {
        environments.watcher = {
            format: 1,
            component: "watcher",
            capabilities: usedBy("watcher"),
            streams: [],
            output_schema: withoutWording(watcher.output_schema),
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
            streams: streams.map((id) => ({
                id,
                schema: withoutWording(watcher!.output_schema),
                labels,
            })),
            ...(view.props_schema ? { props_schema: withoutWording(view.props_schema) } : {}),
        };
    }

    return environments;
}

/** The same for the same content, in any app, on any computer. */
export function environmentId(environment: unknown): string {
    const digest = crypto.createHash("sha256").update(canonicalJson(environment)).digest("hex");
    return `env_${digest}`;
}

/** What a source or `wyco.yaml` can change. The rest is up to the app, whose updates are compared. */
const TERMS = [
    "source",
    "shape",
    "labels",
    "effect",
    "shows",
    "input_schema",
    "output_schema",
    "input_limits",
    "declared",
] as const satisfies readonly (keyof CapabilityUse)[];

export type ChangedTerm = (typeof TERMS)[number];

/**
 * What is no longer as it was approved. `declared` is among it only if the source itself says
 * something else, and not if only the user's settings changed.
 */
export function changedTerms(
    approved: CapabilityUse,
    registered: RegisteredCapability,
    grant: ManifestCapabilityGrant,
): ChangedTerm[] {
    // Without its tier there is nothing to work out
    if (!Object.hasOwn(registered.descriptor.tiers, grant.tier)) {
        return ["shows"];
    }

    const current = termsOf(registered, grant);
    return TERMS.filter((term) => canonicalJson(approved[term]) !== canonicalJson(current[term]));
}
