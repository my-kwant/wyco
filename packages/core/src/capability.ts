import { z } from "zod";

export const JsonSchemaSchema = z.record(z.unknown());
export type JsonSchema = z.infer<typeof JsonSchemaSchema>;

/** Temporal / I/O cardinality of a capability. */
export const CapabilityShapeSchema = z.enum(["request", "stream", "fire"]);
export type CapabilityShape = z.infer<typeof CapabilityShapeSchema>;

/** Orthogonal DIFC labels carried by capabilities. */
export const TaintLabelSchema = z.enum(["sensitive", "untrusted"]);
export type TaintLabel = z.infer<typeof TaintLabelSchema>;

export const CapabilityLabelSchema = z.enum(["sensitive", "untrusted", "external"]);
export type CapabilityLabel = z.infer<typeof CapabilityLabelSchema>;

/** Side-effect class of an invocation. */
export const CapabilityEffectSchema = z.enum(["none", "mutating", "destructive"]);
export type CapabilityEffect = z.infer<typeof CapabilityEffectSchema>;

/** Built-in disclosure reducers enforced at the daemon gate. */
const ReducerKindSchema = z.enum(["exists", "count", "full"]);

/** Disclosure projection spec: either a built-in reducer or a fail-closed FieldMask. */
export const DisclosureTierSpecSchema = z.union([
    z.object({
        reduce: ReducerKindSchema,
    }).strict(),
    z.object({
        fields: z.array(z.string().min(1)).min(1),
    }).strict(),
]);
export type DisclosureTierSpec = z.infer<typeof DisclosureTierSpecSchema>;

export const CapabilityDescriptorSchema = z
    .object({
        id: z.string().min(1),
        server_id: z.string().min(1),
        description: z.string(),
        shape: CapabilityShapeSchema,
        labels: z.array(CapabilityLabelSchema).default([]),
        effect: CapabilityEffectSchema.default("none"),
        input_schema: JsonSchemaSchema,
        output_schema: JsonSchemaSchema,
        tiers: z
            .record(z.string().min(1), DisclosureTierSpecSchema)
            .default({ full: { reduce: "full" } }),
        tier_order: z.array(z.string().min(1)).default(["full"]),
        attested: z.boolean().default(false),
    })
    .strict()
    .superRefine((cap, ctx) => {
        const tierKeys = new Set(Object.keys(cap.tiers));
        const seen = new Set<string>();

        for (const tierName of cap.tier_order) {
            if (!tierKeys.has(tierName)) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ["tier_order"],
                    message: `tier_order references undefined tier "${tierName}"`,
                });
            }
            if (seen.has(tierName)) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ["tier_order"],
                    message: `tier_order contains duplicate tier "${tierName}"`,
                });
            }
            seen.add(tierName);
        }

        for (const key of tierKeys) {
            if (!seen.has(key)) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ["tier_order"],
                    message: `tier "${key}" is missing from tier_order`,
                });
            }
        }
    });

export type CapabilityDescriptor = z.infer<typeof CapabilityDescriptorSchema>;

/**
 * True for a call that is made once for what it does. Views get a promise for it, because each
 * subscriber to an observable would repeat it, and it runs to its end even if the caller leaves.
 */
export function isAction({ shape, effect }: Pick<CapabilityDescriptor, "shape" | "effect">): boolean {
    return shape === "fire" || (shape === "request" && effect !== "none");
}

/**
 * Deterministic TypeScript export identifier for a capability in generated `@wyco/<server>` modules.
 * Strips `<server_id>.` prefix when present and converts dotted/snake/kebab segments to camelCase:
 *   ("nas.shares.list", "nas") -> "sharesList"
 *   ("nas.files.read", "nas")  -> "filesRead"
 *   ("shares")                 -> "shares"
 */
export function capabilityExportName(capabilityId: string, serverId?: string): string {
    let localName = capabilityId;
    if (serverId && localName.startsWith(`${serverId}.`)) {
        localName = localName.slice(serverId.length + 1);
    }

    const parts = localName
        .split(/[._\-/]+/)
        .map((p) => p.trim())
        .filter((p) => p.length > 0);

    if (parts.length === 0) {
        throw new Error(`Invalid capability id "${capabilityId}"`);
    }

    const [first, ...rest] = parts;
    const camel =
        first.charAt(0).toLowerCase() +
        first.slice(1) +
        rest.map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join("");

    if (!/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(camel)) {
        throw new Error(`Capability id "${capabilityId}" produces invalid JS identifier "${camel}"`);
    }

    return camel;
}
