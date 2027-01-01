import { CapabilityLabelSchema, type AsksWhen, type CapabilityLabel, type CapabilityShape } from "@wyco/core";
import { z } from "zod";

/**
 * Until 2027, `effect` said both whether a call does something and when it asks. wyco reads what was saved
 * then in the words of today, so that no unit has to be allowed again only because of them.
 */
const OldEffectSchema = z.enum(["none", "mutating", "destructive"]);
type OldEffect = z.infer<typeof OldEffectSchema>;

const OldShapeSchema = z.enum(["request", "stream", "fire"]);

const OldUseSchema = z
    .object({
        shape: OldShapeSchema,
        labels: z.array(CapabilityLabelSchema),
        effect: OldEffectSchema,
        assumed: z.object({ labels: z.array(CapabilityLabelSchema), effect: OldEffectSchema }).optional(),
        declared: z
            .object({ labels: z.array(CapabilityLabelSchema), effect: OldEffectSchema.optional() })
            .passthrough(),
    })
    .passthrough();

const OldEnvironmentSchema = z
    .object({ format: z.literal(1), capabilities: z.array(OldUseSchema) })
    .passthrough();

interface Behaviour {
    shape: CapabilityShape;
    asks_when?: AsksWhen;
}

const ASKS_WHEN: Record<Exclude<OldEffect, "none">, AsksWhen> = { mutating: "tainted", destructive: "always" };

/** An action that was said to have no effect was one that nobody wanted to be asked about. */
function unaskedAction(labels: readonly CapabilityLabel[]): Behaviour {
    return { shape: "action", asks_when: labels.includes("external") ? "tainted" : "never" };
}

function behaviourOf(
    shape: z.infer<typeof OldShapeSchema>,
    { effect, labels }: { effect: OldEffect; labels: readonly CapabilityLabel[] },
): Behaviour {
    if (shape === "stream") {
        return { shape };
    }
    if (effect !== "none") {
        return { shape: "action", asks_when: ASKS_WHEN[effect] };
    }
    return shape === "fire" ? unaskedAction(labels) : { shape };
}

function todaysUse({ shape, labels, effect, assumed, declared, ...rest }: z.infer<typeof OldUseSchema>) {
    const { effect: declaredEffect, ...source } = declared;
    // Only a setting of the user could turn an action into something without an effect
    const isSetToNone = effect === "none" && (assumed?.effect ?? "none") !== "none";
    return {
        ...rest,
        labels,
        ...(isSetToNone ? unaskedAction(labels) : behaviourOf(shape, { effect, labels })),
        ...(assumed ? { assumed: { labels: assumed.labels, ...behaviourOf(shape, assumed) } } : {}),
        declared: {
            ...source,
            ...(declaredEffect ? behaviourOf(shape, { effect: declaredEffect, labels: declared.labels }) : {}),
        },
    };
}

/** A saved environment in the format of today. Anything else is returned as it is. */
export function inTodaysFormat(stored: unknown): unknown {
    const old = OldEnvironmentSchema.safeParse(stored);
    return old.success ? { ...old.data, format: 2, capabilities: old.data.capabilities.map(todaysUse) } : stored;
}
