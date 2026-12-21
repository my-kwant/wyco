import { z } from "zod";
import { TaintLabelSchema, type TaintLabel } from "./capability.js";

export type CapabilityId = string;

/** Provenance & disclosure record for a single contributing capability emission. */
export const SignalSourceSchema = z
    .object({
        capability_id: z.string().min(1),
        disclosure_tier_id: z.string().min(1),
        labels: z.array(TaintLabelSchema),
    })
    .strict();
export type SignalSource = z.infer<typeof SignalSourceSchema>;

/** Factory for a typed Signal<T> Zod schema. */
export function createSignalSchema<T extends z.ZodTypeAny>(valueSchema: T) {
    return z
        .object({
            value: valueSchema,
            sources: z.array(SignalSourceSchema).min(1),
            timestamp: z.number().int().nonnegative(),
            seq: z.number().int().nonnegative(),
        })
        .strict();
}

export const AnySignalSchema = createSignalSchema(z.unknown());

/** Authoritative daemon/host-minted emission envelope carried over the wire. */
export interface Signal<T = unknown> {
    readonly value: T;
    readonly sources: readonly SignalSource[];
    readonly timestamp: number;
    readonly seq: number;
}

/** Stream lifecycle states communicated via control frames and surfaced by the Trusted Shell. */
export const StreamStatusSchema = z.enum([
    "idle",
    "pending",
    "awaiting_approval",
    "live",
    "stale",
    "rate_limited",
    "completed",
    "errored",
]);
export type StreamStatus = z.infer<typeof StreamStatusSchema>;

export const WycoErrorSchema = z
    .object({
        code: z.string().min(1),
        message: z.string(),
        details: z.record(z.unknown()).optional(),
    })
    .strict();
export type WycoError = z.infer<typeof WycoErrorSchema>;

/** Deduplicated monotonic merge of two signal source lists. */
export function mergeSignalSources(
    a: readonly SignalSource[],
    b: readonly SignalSource[],
): SignalSource[] {
    const byKey = new Map<string, { capability_id: string; disclosure_tier_id: string; labels: Set<TaintLabel> }>();

    for (const src of [...a, ...b]) {
        const key = `${src.capability_id}::${src.disclosure_tier_id}`;
        let entry = byKey.get(key);
        if (!entry) {
            entry = {
                capability_id: src.capability_id,
                disclosure_tier_id: src.disclosure_tier_id,
                labels: new Set<TaintLabel>(),
            };
            byKey.set(key, entry);
        }
        for (const label of src.labels) {
            entry.labels.add(label);
        }
    }

    return [...byKey.values()].map((entry) => ({
        capability_id: entry.capability_id,
        disclosure_tier_id: entry.disclosure_tier_id,
        labels: [...entry.labels],
    }));
}

/** Return the deduplicated union of taint labels across all sources of a Signal. */
export function signalLabels(signal: Pick<Signal<unknown>, "sources">): TaintLabel[] {
    const labels = new Set<TaintLabel>();
    for (const src of signal.sources) {
        for (const label of src.labels) {
            labels.add(label);
        }
    }
    return [...labels];
}

export function signalHasLabel(
    signal: Pick<Signal<unknown>, "sources">,
    label: TaintLabel,
): boolean {
    return signal.sources.some((src) => src.labels.includes(label));
}
