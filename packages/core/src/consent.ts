import { z } from "zod";
import { CapabilityLabelSchema } from "./capability.js";

/** Direct agent invocation channel: returned to LLM vs. Trusted Shell /view/json. */
export const CallerChannelSchema = z.enum(["agent", "view_only"]);
export type CallerChannel = z.infer<typeof CallerChannelSchema>;

/** What a caller is asking the user to decide. */
export const ApprovalKindSchema = z.enum(["agent_call", "app_call", "props"]);
export type ApprovalKind = z.infer<typeof ApprovalKindSchema>;

/**
 * Lifecycle of an approval request.
 * `awaiting_confirmation` decides whether the action runs; `awaiting_release` decides whether
 * an already-held `sensitive` result reaches the agent. They are separate user decisions.
 */
export const ApprovalStatusSchema = z.enum([
    "awaiting_confirmation",
    "running",
    "awaiting_release",
    "released",
    "collected",
    "declined",
    "failed",
    "expired",
]);
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;

export const ApprovalDecisionSchema = z.enum(["approve", "decline"]);
export type ApprovalDecision = z.infer<typeof ApprovalDecisionSchema>;

/** Which of the two decisions the user is answering (guards against answering an unseen one). */
export const ApprovalStageSchema = z.enum(["confirmation", "release"]);
export type ApprovalStage = z.infer<typeof ApprovalStageSchema>;

/**
 * Trusted-Shell-only view of a pending request. `input` and `payload` hold private values and
 * must never be returned to an agent or written to the audit log.
 */
export const ApprovalRequestSchema = z
    .object({
        id: z.string().min(1),
        kind: ApprovalKindSchema,
        status: ApprovalStatusSchema,
        required: z.enum(["none", "per_invocation", "typed_confirm"]),
        /** Capability id, or the app id for a props update. Typed confirmation must match it. */
        target: z.string().min(1),
        disclosure_tier_id: z.string().min(1).optional(),
        channel: CallerChannelSchema.optional(),
        labels: z.array(CapabilityLabelSchema),
        actor_id: z.string().min(1),
        purpose: z.string(),
        input: z.unknown(),
        payload: z.unknown().optional(),
        shell_error: z.string().optional(),
        created_at: z.number().int().nonnegative(),
        expires_at: z.number().int().nonnegative(),
    })
    .strict();
export type ApprovalRequest = z.infer<typeof ApprovalRequestSchema>;

/** Who asked for something. `user` is the person using the Trusted Shell. */
export const RequesterSchema = z
    .object({
        actor: z.enum(["agent", "app", "user"]),
        /** An agent chooses its own name, so this proves nothing. */
        actor_id: z.string().min(1),
    })
    .strict();
export type Requester = z.infer<typeof RequesterSchema>;

/**
 * Who a record is about: the agent or app that made a call, or whoever decided on a request.
 * `policy` is wyco following its own rules, without asking the user.
 */
export const DecisionActorSchema = z.enum(["agent", "app", "user", "policy"]);
export type DecisionActor = z.infer<typeof DecisionActorSchema>;

export const DecisionOutcomeSchema = z.enum(["granted", "denied"]);
export type DecisionOutcome = z.infer<typeof DecisionOutcomeSchema>;

export const RevisionRefSchema = z
    .object({
        revision_id: z.string().min(1),
        /** Counts up from 1 for each application, for people to refer to. */
        revision_number: z.number().int().positive(),
    })
    .strict();

export type RevisionRef = z.infer<typeof RevisionRefSchema>;

/** Which version of an application a record is about. */
export const RevisionTraceSchema = RevisionRefSchema.extend({
    app_id: z.string().min(1),
    installation_id: z.string().min(1),
    component: z.string().min(1).optional(),
    /** The update that last widened the access used. Missing if an older revision cannot be read. */
    access_from: RevisionRefSchema.optional(),
}).strict();
export type RevisionTrace = z.infer<typeof RevisionTraceSchema>;

/** Immutable audit log record for every gate decision, approval, and release. */
export const DecisionRecordSchema = z
    .object({
        id: z.string().min(1),
        at: z.number().int().nonnegative(),
        actor: DecisionActorSchema,
        actor_id: z.string().min(1),
        purpose: z.string(),
        action: z.string().min(1),
        outcome: DecisionOutcomeSchema,
        /** Who had asked, where somebody else decided. Not known for every older update. */
        requested_by: RequesterSchema.optional(),
        /** Missing on agents' own calls, and on records from before revisions existed. */
        trace: RevisionTraceSchema.optional(),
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
