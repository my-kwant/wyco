import {
    CapabilityDescriptorSchema,
    CapabilityEffectSchema,
    CapabilityLabelSchema,
    DisclosureTierSpecSchema,
    JsonSchemaSchema,
    type BoundaryAttestation,
    type CapabilityDescriptor,
    type CapabilityEffect,
    type CapabilityLabel,
    type JsonSchema,
} from "@wyco/core";
import type { Observable } from "rxjs";
import YAML from "yaml";
import { z } from "zod";
import { placeTiers } from "../gate/tiers.js";
import { SECRET_NAME } from "./secrets.js";

/**
 * User-set access for direct agent calls. `allow_tiers` skips the input confirmation and the
 * release preview for those tiers. `destructive` capabilities cannot be allowed.
 */
const AgentAccessSchema = z.union([
    z.literal("deny"),
    z.object({ allow_tiers: z.array(z.string().min(1)).min(1) }).strict(),
]);
export type AgentAccess = z.infer<typeof AgentAccessSchema>;

const ToolOverrideSchema = z
    .object({
        effect: CapabilityEffectSchema.optional(),
        labels: z.array(CapabilityLabelSchema).optional(),
        tiers: z.record(z.string().min(1), DisclosureTierSpecSchema).optional(),
        tier_order: z.array(z.string().min(1)).optional(),
        input_constraints: JsonSchemaSchema.optional(),
        agent_access: AgentAccessSchema.optional(),
    })
    .strict();

const ServerConfigSchema = z
    .object({
        command: z.array(z.string().min(1)).min(1),
        /** Plain settings. Keys belong in `secrets`. */
        env: z.record(z.string()).optional(),
        /** Names of the keys this source needs. Values never go in this file. */
        secrets: z
            .array(z.string().regex(SECRET_NAME, "list only the key's name, not its value"))
            .optional(),
        /** Whether it returns private data. Until the user says, wyco assumes so. */
        private: z.boolean().optional(),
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

const WycoYamlSchema = z
    .object({
        servers: z.record(z.string().min(1), ServerConfigSchema).default({}),
    })
    .strict();
export type WycoYamlConfig = z.infer<typeof WycoYamlSchema>;

/** Starts a call. Unsubscribing from an observable cancels it. */
export type CapabilityInvoker = (input: unknown) => Observable<unknown> | Promise<unknown>;

export interface RegisteredCapability {
    /** With the user's settings and wyco's guesses. */
    descriptor: CapabilityDescriptor;
    /** Without the settings. */
    assumed: Assumed;
    /** Without either. */
    declared: Declared & Pick<CapabilityDescriptor, "tiers">;
    inputConstraints?: JsonSchema;
    agentAccess?: AgentAccess;
    invoker?: CapabilityInvoker;
}

/** What applies to a capability once the user's settings are taken into account. */
export interface CapabilitySettings extends Assumed {
    /** Only the tiers that the user defined. */
    tiers: CapabilityDescriptor["tiers"];
    inputConstraints?: JsonSchema;
}

export function parseWycoYaml(yamlText: string): WycoYamlConfig {
    const raw = YAML.parse(yamlText) ?? {};
    return WycoYamlSchema.parse(raw);
}

/** What a source itself says about a capability. The rest of its descriptor is wyco's guess. */
export interface Declared {
    labels: readonly CapabilityLabel[];
    effect?: CapabilityEffect;
}

/** What a source says, with wyco's guesses where it says nothing. */
export type Assumed = Pick<CapabilityDescriptor, "labels" | "effect">;

/** For tools whose source says nothing about what they return, or where their input goes. */
export const CAUTIOUS_LABELS: readonly CapabilityLabel[] = ["sensitive", "untrusted", "external"];

function assume(descriptor: CapabilityDescriptor, declared: Declared): Assumed {
    const isUnlabelled = !descriptor.attested && descriptor.labels.length === 0;
    const guessed = isUnlabelled ? CAUTIOUS_LABELS : descriptor.labels;
    return {
        labels: [...new Set([...declared.labels, ...guessed])],
        effect: strictestEffect(declared.effect ?? "none", descriptor.effect),
    };
}

/** The labels of a capability, unless the user set them for this one. */
function labelsFor(
    assumed: Assumed,
    declared: Declared,
    config: ServerConfig | undefined,
): CapabilityLabel[] {
    let guessed = assumed.labels;
    if (config?.private === false) {
        guessed = guessed.filter((label) => label !== "sensitive");
    }

    const labels = new Set([...declared.labels, ...guessed, ...(config?.defaults?.labels ?? [])]);
    if (config?.private) {
        labels.add("sensitive");
    }
    return [...labels];
}

export function strictestEffect(a: CapabilityEffect, b: CapabilityEffect): CapabilityEffect {
    const order = CapabilityEffectSchema.options;
    return order.indexOf(a) > order.indexOf(b) ? a : b;
}

/**
 * Curated daemon capability registry.
 * - Stores validated CapabilityDescriptors and runtime invokers.
 * - Applies the user's `defaults` and `overrides` from `wyco.yaml`.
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

    private overrideFor(serverId: string, id: string) {
        const overrides = this.serverConfigs.get(serverId)?.overrides;
        const toolName = id.startsWith(`${serverId}.`) ? id.slice(serverId.length + 1) : id;
        return overrides?.[toolName] ?? overrides?.[id];
    }

    /**
     * The user's settings in `wyco.yaml` for one capability, applied to what its source says now or
     * said when it was approved:
     * - `private` answers whether the source returns private data. It cannot take back what the
     *   source declared.
     * - `defaults` add labels, and take the place of the effect that wyco guessed. They never lower
     *   what the source declared.
     * - `overrides` name one tool, so they are the last word on it.
     */
    settingsFor(
        { id, source }: { id: string; source: string },
        assumed: Assumed,
        declared: Declared,
    ): CapabilitySettings {
        const config = this.serverConfigs.get(source);
        const override = this.overrideFor(source, id);
        const defaultEffect = config?.defaults?.effect ?? assumed.effect;

        return {
            labels: override?.labels ?? labelsFor(assumed, declared, config),
            effect: override?.effect ?? strictestEffect(declared.effect ?? "none", defaultEffect),
            tiers: override?.tiers ?? {},
            inputConstraints: override?.input_constraints,
        };
    }

    /** Registers a capability with the user's settings for it. */
    register(
        rawDescriptor: CapabilityDescriptor,
        invoker?: CapabilityInvoker,
        declared: Declared = rawDescriptor,
    ): CapabilityDescriptor {
        const { id, server_id: source } = rawDescriptor;
        const override = this.overrideFor(source, id);
        const assumed = assume(rawDescriptor, declared);
        const { labels, effect, ...settings } = this.settingsFor({ id, source }, assumed, declared);

        const tiers = { ...rawDescriptor.tiers, ...settings.tiers };
        const tierOrder =
            override?.tier_order ??
            placeTiers(rawDescriptor.tier_order, { tiers, output_schema: rawDescriptor.output_schema });

        const validated = CapabilityDescriptorSchema.parse({
            ...rawDescriptor,
            labels,
            effect,
            tiers,
            tier_order: tierOrder,
        });

        const access = override?.agent_access;
        if (access && access !== "deny") {
            if (validated.effect === "destructive") {
                throw new Error(
                    `wyco.yaml: "${validated.id}" is destructive and cannot set agent_access.allow_tiers`,
                );
            }
            const unknown = access.allow_tiers.filter((t) => !(t in validated.tiers));
            if (unknown.length > 0) {
                throw new Error(
                    `wyco.yaml: "${validated.id}" agent_access names unknown tier(s): ${unknown.join(", ")}`,
                );
            }
        }

        this.entries.set(validated.id, {
            descriptor: validated,
            assumed,
            declared: { ...declared, tiers: rawDescriptor.tiers },
            inputConstraints: settings.inputConstraints,
            agentAccess: access,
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

    /** User-configured agent access, for display in the Trusted Shell. */
    agentAccess(): Record<string, AgentAccess> {
        return Object.fromEntries(
            [...this.entries.entries()].flatMap(([id, e]) =>
                e.agentAccess ? [[id, e.agentAccess] as const] : [],
            ),
        );
    }

    attestation(): BoundaryAttestation {
        const count = this.entries.size;
        return {
            governed_capabilities: count,
            ambient_warning: `wyco governs ${count} registered capability(ies). Ambient harness channels (direct filesystem, shell, or browser access outside wyco) are not blocked or observed. An agent with shell access as your OS user may be able to read wyco's own files and credentials.`,
            attested_at: Date.now(),
        };
    }
}
