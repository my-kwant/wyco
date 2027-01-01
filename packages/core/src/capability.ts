import { z } from "zod";

export const JsonSchemaSchema = z.record(z.unknown());
export type JsonSchema = z.infer<typeof JsonSchemaSchema>;

/**
 * What kind of call it is. `request` reads one value, and `stream` reads many. `action` is for a call where it
 * matters that it happened, and not only what it returned. It is made once and runs to its end, even if the
 * caller leaves.
 */
export const CapabilityShapeSchema = z.enum(["request", "stream", "action"]);
export type CapabilityShape = z.infer<typeof CapabilityShapeSchema>;

/** Orthogonal DIFC labels carried by capabilities. */
export const TaintLabelSchema = z.enum(["sensitive", "untrusted"]);
export type TaintLabel = z.infer<typeof TaintLabelSchema>;

export const CapabilityLabelSchema = z.enum(["sensitive", "untrusted", "external"]);
export type CapabilityLabel = z.infer<typeof CapabilityLabelSchema>;

/**
 * When the user is asked before an `action`: never, if the caller can read text from outside, or always. From
 * the least strict to the strictest.
 */
export const AsksWhenSchema = z.enum(["never", "tainted", "always"]);
export type AsksWhen = z.infer<typeof AsksWhenSchema>;

/** The stricter of two. Undefined stands for a call that only reads, which is less than any action. */
export function strictestAsksWhen(a: AsksWhen | undefined, b: AsksWhen | undefined): AsksWhen | undefined {
    const rank = (value: AsksWhen | undefined) => (value ? AsksWhenSchema.options.indexOf(value) : -1);
    return rank(a) > rank(b) ? a : b;
}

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
        /** Every `action` has it, and nothing else. */
        asks_when: AsksWhenSchema.optional(),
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
        const refuseAsksWhen = (message: string) => {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["asks_when"], message });
        };
        if (cap.shape === "action" && cap.asks_when === undefined) {
            refuseAsksWhen("an action has to say when it asks");
        }
        if (cap.shape !== "action" && cap.asks_when !== undefined) {
            refuseAsksWhen(`only an action has it, and this is a ${cap.shape}`);
        }
        if (cap.asks_when === "never" && cap.labels.includes("external")) {
            refuseAsksWhen('an external action can\'t be "never", because it could carry private data out');
        }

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

/** True for an action that has nothing to return. */
export function returnsNothing({ shape, output_schema }: Pick<CapabilityDescriptor, "shape" | "output_schema">): boolean {
    return shape === "action" && output_schema.type === "null";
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
