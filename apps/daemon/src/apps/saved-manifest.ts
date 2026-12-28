import { ApplicationManifestSchema } from "@wyco/core";
import { z } from "zod";

/** The parts of the old form that changed: each component had its own list of capabilities. */
const OldFormSchema = z
    .object({
        capabilities: z.array(z.object({ id: z.string() }).passthrough()),
        components: z.record(
            z.object({ allowed_capabilities: z.array(z.string()).default([]) }).passthrough(),
        ),
    })
    .passthrough();

/**
 * Turns those lists into `used_by`, without what no component used: the old form could ask for that.
 * A manifest that is already in the new form stays the same.
 */
function toCurrentForm(saved: unknown): unknown {
    const parsed = OldFormSchema.safeParse(saved);
    if (!parsed.success) {
        // Neither form: the schema below says what is wrong with it
        return saved;
    }

    const components = Object.entries(parsed.data.components);
    const usersOf = (capabilityId: string) =>
        components
            .filter(([, { allowed_capabilities }]) => allowed_capabilities.includes(capabilityId))
            .map(([name]) => name);

    return {
        ...parsed.data,
        capabilities: parsed.data.capabilities
            .map((grant): { used_by?: unknown } => ({ used_by: usersOf(grant.id), ...grant }))
            .filter(({ used_by }) => !Array.isArray(used_by) || used_by.length > 0),
        components: Object.fromEntries(
            components.map(([name, { allowed_capabilities: _, ...component }]) => [name, component]),
        ),
    };
}

/** Reads any manifest that wyco saved, also from before `used_by`. Files are never rewritten. */
export const SavedManifestSchema = z.preprocess(toCurrentForm, ApplicationManifestSchema);
