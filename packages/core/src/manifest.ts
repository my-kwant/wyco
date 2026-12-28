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
    "planned",
    "approved",
    "running",
    "stopped",
    "errored",
]);
export type ApplicationLifecycle = z.infer<typeof ApplicationLifecycleSchema>;

/** The parts an application can have. Their names also say which file and runtime each one has. */
export const COMPONENT_NAMES = ["view", "watcher"] as const;
export type ComponentName = (typeof COMPONENT_NAMES)[number];

/** Capability grant requested by an Application in wyco.json. */
export const ManifestCapabilityGrantSchema = z
    .object({
        id: z.string().min(1),
        tier: z.string().min(1).default("full"),
        /** The components that may use it. No other one can, whatever its code says. */
        used_by: z
            .array(z.enum(COMPONENT_NAMES), {
                required_error:
                    'List the components that use it, such as ["view"]. This replaces allowed_capabilities in the components.',
            })
            .transform((names) => COMPONENT_NAMES.filter((name) => names.includes(name))),
        confirm: ConfirmationModeSchema.optional(),
        max_calls_per_minute: z.number().int().positive().optional(),
        /** Optional user/plan JSON Schema overlay narrowing allowed capability inputs. */
        input_constraints: JsonSchemaSchema.optional(),
    })
    .strict();
export type ManifestCapabilityGrant = z.infer<typeof ManifestCapabilityGrantSchema>;

/** Sandboxed browser iframe component (`view.tsx`). */
const ViewComponentSchema = z
    .object({
        entry: z.string().min(1).default("view.tsx"),
        runtime: z.literal("browser_iframe").default("browser_iframe"),
        allowed_streams: z.array(z.string().min(1)).optional(),
        /** Optional JSON Schema for agent-supplied props passed to `export default function View(props)`. */
        props_schema: JsonSchemaSchema.optional(),
    })
    .strict();

/** Default-deny Deno background worker component (`watcher.ts`). */
const WatcherComponentSchema = z
    .object({
        entry: z.string().min(1).default("watcher.ts"),
        runtime: z.literal("deno_worker").default("deno_worker"),
        output_schema: JsonSchemaSchema,
    })
    .strict();

/**
 * A manifest as wyco keeps it. Unlike a new one, it can hold a capability that no component uses:
 * apps from before `used_by` could ask for one, and it still counts for what the user is asked.
 */
export const StoredManifestSchema = z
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

            for (const name of cap.used_by) {
                if (!manifest.components[name]) {
                    ctx.addIssue({
                        code: z.ZodIssueCode.custom,
                        path: ["capabilities", idx, "used_by"],
                        message: `"${cap.id}" is used by "${name}", but the app has no "${name}" component`,
                    });
                }
            }
        });

        if (manifest.components.view) {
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
    });

/** Static manifest (`wyco.json`) governing an Application's capabilities and components. */
export const ApplicationManifestSchema = StoredManifestSchema.superRefine((manifest, ctx) => {
    manifest.capabilities.forEach((cap, idx) => {
        if (cap.used_by.length === 0) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["capabilities", idx, "used_by"],
                message: "Name at least one component, or leave out a capability that nothing uses",
            });
        }
    });
});

export type ApplicationManifest = z.infer<typeof ApplicationManifestSchema>;

/** What one component may use. */
export function grantsOf(
    manifest: ApplicationManifest,
    component: ComponentName,
): ManifestCapabilityGrant[] {
    return manifest.capabilities.filter((grant) => grant.used_by.includes(component));
}
