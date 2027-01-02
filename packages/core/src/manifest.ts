import { z } from "zod";
import { JsonSchemaSchema } from "./capability.js";
import { LookSchema } from "./look.js";

/** Confirmation escalation levels enforced by the daemon gate. */
export const ConfirmationModeSchema = z.enum([
    "none",
    "per_invocation",
    "typed_confirm",
]);
export type ConfirmationMode = z.infer<typeof ConfirmationModeSchema>;

/** Unit lifecycle states. */
export const UnitLifecycleSchema = z.enum([
    "planned",
    "approved",
    "running",
    "stopped",
    "errored",
]);
export type UnitLifecycle = z.infer<typeof UnitLifecycleSchema>;

/** No dot, so that it can't be mistaken for a capability of a source, such as `nas.shares`. */
export const UNIT_ID = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

/** What a unit may do with one capability, or with another unit. */
export const GrantSchema = z
    .object({
        /** No default: whoever says nothing must not get everything without anyone noticing. */
        tier: z.string().min(1),
        /** Whether the unit is of use without this. Then the user can turn it off, and its code finds `undefined`. */
        optional: z.boolean().optional(),
        confirm: ConfirmationModeSchema.optional(),
        /**
         * Only for a unit that has one run for all: whether code may start it. Without this, following it starts
         * it if that changes nothing, and otherwise only reads what it sends while it runs.
         */
        start: z.boolean().optional(),
        max_calls_per_minute: z.number().int().positive().optional(),
        /** Optional user/plan JSON Schema overlay narrowing allowed capability inputs. */
        input_constraints: JsonSchemaSchema.optional(),
    })
    .strict();
export type Grant = z.infer<typeof GrantSchema>;

export const UnitOutputSchema = z
    .object({
        /** `request` gives one value for each call, and `stream` goes on. */
        shape: z.enum(["request", "stream"]),
        schema: JsonSchemaSchema,
    })
    .strict();
export type UnitOutput = z.infer<typeof UnitOutputSchema>;

/** Code that is given some capabilities, and can become one itself. Its ID is not part of it. */
export const UnitManifestSchema = z
    .object({
        purpose: z.string().min(1),
        /** `screen` is a view in a sandboxed frame, and `background` a program without any access of its own. */
        runs: z.enum(["screen", "background"]),
        /** All that its code can call, by ID: capabilities of the sources, and other units. */
        uses: z.record(z.string().min(1), GrantSchema).default({}),
        /** What a view is opened with, or what a unit gives this one when it uses it. */
        input: JsonSchemaSchema.optional(),
        /** Only a unit with an output can be used by others. */
        output: UnitOutputSchema.optional(),
        /** How the tile of a view looks. Gives no access, so a change of it needs no approval. */
        look: LookSchema.optional(),
    })
    .strict()
    .superRefine(({ runs, input, output, look }, ctx) => {
        const refuse = (path: string, message: string) => {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });
        };
        if (runs === "screen" && output) {
            refuse("output", "A unit that runs on the screen can't have an output yet");
        }
        if (runs === "background" && look) {
            refuse("look", "Only a unit that runs on the screen has a look");
        }
        if (runs === "background" && input && !output) {
            refuse("output", "Its input comes from the units that use it, and they can only use one with an output");
        }
    });
export type UnitManifest = z.infer<typeof UnitManifestSchema>;

/** What an agent plans at once, by ID. Units that use each other belong in one plan. */
export const UnitPlanSchema = z
    .object({ units: z.record(z.string().regex(UNIT_ID), z.unknown()) })
    .strict();
