import { z } from "zod";
import { TaintLabelSchema } from "./capability.js";

/** Provenance & disclosure record for a single contributing capability emission. */
export const SignalSourceSchema = z
    .object({
        capability_id: z.string().min(1),
        disclosure_tier_id: z.string().min(1),
        labels: z.array(TaintLabelSchema),
    })
    .strict();
export type SignalSource = z.infer<typeof SignalSourceSchema>;

export const AnySignalSchema = z
    .object({
        value: z.unknown(),
        sources: z.array(SignalSourceSchema).min(1),
        timestamp: z.number().int().nonnegative(),
    })
    .strict();

/** Authoritative daemon/host-minted emission envelope carried over the wire. */
export interface Signal<T = unknown> {
    readonly value: T;
    readonly sources: SignalSource[];
    readonly timestamp: number;
}
