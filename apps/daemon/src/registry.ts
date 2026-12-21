import {
    CapabilityDescriptorSchema,
    CapabilityEffectSchema,
    CapabilityLabelSchema,
    DisclosureTierSpecSchema,
    JsonSchemaSchema,
    type BoundaryAttestation,
    type CapabilityDescriptor,
    type JsonSchema,
} from "@wyco/core";
import YAML from "yaml";
import { z } from "zod";

export const ToolOverrideSchema = z
    .object({
        effect: CapabilityEffectSchema.optional(),
        labels: z.array(CapabilityLabelSchema).optional(),
        tiers: z.record(z.string().min(1), DisclosureTierSpecSchema).optional(),
        tier_order: z.array(z.string().min(1)).optional(),
        input_constraints: JsonSchemaSchema.optional(),
    })
    .strict();
export type ToolOverride = z.infer<typeof ToolOverrideSchema>;

export const ServerConfigSchema = z
    .object({
        command: z.array(z.string().min(1)).min(1),
        env: z.record(z.string()).optional(),
        defaults: z
            .object({
                labels: z.array(CapabilityLabelSchema).optional(),
                effect: CapabilityEffectSchema.optional(),
            })
            .strict()
            .optional(),
        overrides: z.record(z.string().min(1), ToolOverrideSchema).optional(),
    })
    .strict();
export type ServerConfig = z.infer<typeof ServerConfigSchema>;

export const WycoYamlSchema = z
    .object({
        servers: z.record(z.string().min(1), ServerConfigSchema).default({}),
    })
    .strict();
export type WycoYamlConfig = z.infer<typeof WycoYamlSchema>;

export type CapabilityInvoker = (
    input: unknown,
    signal?: AbortSignal,
) => Promise<unknown> | AsyncIterable<unknown>;

export interface RegisteredCapability {
    descriptor: CapabilityDescriptor;
    inputConstraints?: JsonSchema;
    invoker?: CapabilityInvoker;
}

export function parseWycoYaml(yamlText: string): WycoYamlConfig {
    const raw = YAML.parse(yamlText) ?? {};
    return WycoYamlSchema.parse(raw);
}

/**
 * Curated daemon capability registry.
 * - Stores validated CapabilityDescriptors and runtime invokers.
 * - Applies brownfield defaults (`["untrusted", "external"]`) and `wyco.yaml` overrides.
 */
export class CapabilityRegistry {
    private readonly entries = new Map<string, RegisteredCapability>();
    private readonly serverConfigs = new Map<string, ServerConfig>();

    loadConfig(config: WycoYamlConfig): void {
        for (const [serverId, srvCfg] of Object.entries(config.servers)) {
            this.serverConfigs.set(serverId, srvCfg);
        }
    }

    getServerConfigs(): ReadonlyMap<string, ServerConfig> {
        return this.serverConfigs;
    }

    /**
     * Registers a capability descriptor. If `wyco.yaml` defines defaults/overrides for
     * `descriptor.server_id`, they are applied cleanly (and unattested brownfield tools
     * default to `["untrusted", "external"]`).
     */
    register(
        rawDescriptor: CapabilityDescriptor,
        invoker?: CapabilityInvoker,
    ): CapabilityDescriptor {
        const srvCfg = this.serverConfigs.get(rawDescriptor.server_id);
        const localToolName = rawDescriptor.id.startsWith(`${rawDescriptor.server_id}.`)
            ? rawDescriptor.id.slice(rawDescriptor.server_id.length + 1)
            : rawDescriptor.id;
        const override = srvCfg?.overrides?.[localToolName] ?? srvCfg?.overrides?.[rawDescriptor.id];

        let labels = rawDescriptor.labels;
        if (!rawDescriptor.attested && labels.length === 0) {
            labels = srvCfg?.defaults?.labels ?? ["untrusted", "external"];
        }
        if (override?.labels) {
            labels = override.labels;
        }

        const effect = override?.effect ?? srvCfg?.defaults?.effect ?? rawDescriptor.effect;
        const tiers = override?.tiers
            ? { ...rawDescriptor.tiers, ...override.tiers }
            : rawDescriptor.tiers;
        const tierOrder = override?.tier_order ?? Object.keys(tiers);

        const validated = CapabilityDescriptorSchema.parse({
            ...rawDescriptor,
            labels,
            effect,
            tiers,
            tier_order: tierOrder,
        });

        this.entries.set(validated.id, {
            descriptor: validated,
            inputConstraints: override?.input_constraints,
            invoker,
        });

        return validated;
    }

    get(id: string): RegisteredCapability | undefined {
        return this.entries.get(id);
    }

    descriptorsMap(): Map<string, CapabilityDescriptor> {
        const map = new Map<string, CapabilityDescriptor>();
        for (const [id, entry] of this.entries.entries()) {
            map.set(id, entry.descriptor);
        }
        return map;
    }

    catalogue(): CapabilityDescriptor[] {
        return [...this.entries.values()].map((e) => structuredClone(e.descriptor));
    }

    attestation(): BoundaryAttestation {
        const count = this.entries.size;
        return {
            governed_capabilities: count,
            ambient_warning: `wyco governs ${count} registered capability(ies). Ambient harness channels (direct filesystem, shell, or browser access outside wyco) are not blocked or observed.`,
            attested_at: Date.now(),
        };
    }
}
