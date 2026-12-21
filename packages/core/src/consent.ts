import { z } from "zod";
import { TaintLabelSchema } from "./capability.js";

/** Direct agent invocation channel: returned to LLM vs. Trusted Shell /view/json. */
export const CallerChannelSchema = z.enum(["agent", "view_only"]);
export type CallerChannel = z.infer<typeof CallerChannelSchema>;

/** Individual recorded taint source inside an agent session's 2-bit DIFC ExposureState. */
export const ExposureSourceSchema = z
    .object({
        source_id: z.string().min(1),
        capability_id: z.string().min(1),
        label: TaintLabelSchema,
        disclosure_tier_id: z.string().min(1),
        preview: z.string(),
        declassified: z.boolean().default(false),
    })
    .strict();
export type ExposureSource = z.infer<typeof ExposureSourceSchema>;

/** Persistent 2-bit DIFC exposure state tracked per agent session. */
export const ExposureStateSchema = z
    .object({
        session_id: z.string().min(1),
        has_private_data: z.boolean(),
        has_untrusted_input: z.boolean(),
        sources: z.array(ExposureSourceSchema),
    })
    .strict();
export type ExposureState = z.infer<typeof ExposureStateSchema>;

export const DecisionActorSchema = z.enum(["agent", "app"]);
export type DecisionActor = z.infer<typeof DecisionActorSchema>;

export const DecisionOutcomeSchema = z.enum([
    "granted",
    "denied",
    "modified",
    "declassified",
]);
export type DecisionOutcome = z.infer<typeof DecisionOutcomeSchema>;

/** Immutable audit log record for every gate decision, approval, and declassification. */
export const DecisionRecordSchema = z
    .object({
        id: z.string().min(1),
        at: z.number().int().nonnegative(),
        actor: DecisionActorSchema,
        actor_id: z.string().min(1),
        purpose: z.string(),
        action: z.string().min(1),
        outcome: DecisionOutcomeSchema,
        details: z.record(z.unknown()).optional(),
    })
    .strict();
export type DecisionRecord = z.infer<typeof DecisionRecordSchema>;

/** Honest-boundary attestation surfaced in the Trusted Shell. */
export const BoundaryAttestationSchema = z
    .object({
        governed_capabilities: z.number().int().nonnegative(),
        ambient_warning: z.string().min(1),
        attested_at: z.number().int().nonnegative(),
    })
    .strict();
export type BoundaryAttestation = z.infer<typeof BoundaryAttestationSchema>;
