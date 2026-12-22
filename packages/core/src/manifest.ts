import { z } from "zod";
import { JsonSchemaSchema } from "./capability.js";

/** Confirmation escalation levels enforced by the daemon gate. */
export const ConfirmationModeSchema = z.enum([
    "none",
    "per_invocation",
    "typed_confirm",
]);
export type ConfirmationMode = z.infer<typeof ConfirmationModeSchema>;

/** Application lifecycle states. */
export const ApplicationLifecycleSchema = z.enum([
    "draft",
    "planned",
    "approved",
    "running",
    "stopped",
    "errored",
]);
export type ApplicationLifecycle = z.infer<typeof ApplicationLifecycleSchema>;

/** Capability grant requested by an Application in wyco.json. */
export const ManifestCapabilityGrantSchema = z
    .object({
        id: z.string().min(1),
        tier: z.string().min(1).default("full"),
        confirm: ConfirmationModeSchema.optional(),
        max_calls_per_minute: z.number().int().positive().optional(),
        /** Optional user/plan JSON Schema overlay narrowing allowed capability inputs. */
        input_constraints: JsonSchemaSchema.optional(),
    })
    .strict();
export type ManifestCapabilityGrant = z.infer<typeof ManifestCapabilityGrantSchema>;

/** Sandboxed browser iframe component (`view.tsx`). */
export const ViewComponentSchema = z
    .object({
        entry: z.string().min(1),
        runtime: z.literal("browser_iframe"),
        allowed_capabilities: z.array(z.string().min(1)).default([]),
        allowed_streams: z.array(z.string().min(1)).optional(),
        /** Optional JSON Schema for agent-supplied props passed to `export default function View(props)`. */
        props_schema: JsonSchemaSchema.optional(),
    })
    .strict();
export type ViewComponent = z.infer<typeof ViewComponentSchema>;

/** Default-deny Deno background worker component (`watcher.ts`). */
export const WatcherComponentSchema = z
    .object({
        entry: z.string().min(1),
        runtime: z.literal("deno_worker"),
        allowed_capabilities: z.array(z.string().min(1)).default([]),
        output_schema: JsonSchemaSchema,
    })
    .strict();
export type WatcherComponent = z.infer<typeof WatcherComponentSchema>;

/** Static manifest (`wyco.json`) governing an Application's capabilities and components. */
export const ApplicationManifestSchema = z
    .object({
        id: z.string().min(1),
        name: z.string().min(1),
        version: z.string().min(1),
        purpose: z.string().min(1),
        capabilities: z.array(ManifestCapabilityGrantSchema),
        components: z
            .object({
                view: ViewComponentSchema.optional(),
                watcher: WatcherComponentSchema.optional(),
            })
            .strict(),
    })
    .strict()
    .superRefine((manifest, ctx) => {
        if (!manifest.components.view && !manifest.components.watcher) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["components"],
                message: "Application manifest must declare at least one component (view or watcher)",
            });
        }

        const declaredCaps = new Set<string>();
        manifest.capabilities.forEach((cap, idx) => {
            if (declaredCaps.has(cap.id)) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ["capabilities", idx, "id"],
                    message: `Duplicate capability grant "${cap.id}" in manifest`,
                });
            }
            declaredCaps.add(cap.id);
        });

        const checkAllowed = (
            componentName: "view" | "watcher",
            allowed: readonly string[],
        ) => {
            for (const capId of allowed) {
                if (!declaredCaps.has(capId)) {
                    ctx.addIssue({
                        code: z.ZodIssueCode.custom,
                        path: ["components", componentName, "allowed_capabilities"],
                        message: `Component "${componentName}" references undeclared capability "${capId}"`,
                    });
                }
            }
        };

        if (manifest.components.view) {
            checkAllowed("view", manifest.components.view.allowed_capabilities);

            const declaredStreams = new Set<string>();
            if (manifest.components.watcher) {
                declaredStreams.add("watcher");
            }

            for (const streamId of manifest.components.view.allowed_streams ?? []) {
                if (!declaredStreams.has(streamId)) {
                    const available =
                        declaredStreams.size > 0
                            ? `declared streams: [${[...declaredStreams].join(", ")}]`
                            : "no watcher component is declared";
                    ctx.addIssue({
                        code: z.ZodIssueCode.custom,
                        path: ["components", "view", "allowed_streams"],
                        message: `View references unknown stream "${streamId}" (${available})`,
                    });
                }
            }
        }

        if (manifest.components.watcher) {
            checkAllowed("watcher", manifest.components.watcher.allowed_capabilities);
        }
    });

export type ApplicationManifest = z.infer<typeof ApplicationManifestSchema>;
