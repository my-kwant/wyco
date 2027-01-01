import { isDeepStrictEqual } from "node:util";
import {
    AsksWhenSchema,
    CapabilityDescriptorSchema,
    CapabilityLabelSchema,
    DisclosureTierSpecSchema,
    JsonSchemaSchema,
    strictestAsksWhen,
    type AsksWhen,
    type BoundaryAttestation,
    type CapabilityDescriptor,
    type CapabilityLabel,
    type CapabilityShape,
    type JsonSchema,
} from "@wyco/core";
import { Subject, type Observable } from "rxjs";
import YAML from "yaml";
import { z } from "zod";
import type { DeviceControl } from "../gate/control.js";
import { placeTiers } from "../gate/tiers.js";
import type { Caller } from "../units/caller.js";
import { SECRET_NAME } from "./secrets.js";

/** Keeps agents from calling a tool themselves. The shell has the choices that let them do more. */
const AgentAccessSchema = z.literal("deny", {
    errorMap: () => ({
        message: 'can only be "deny". What agents may do without asking is on the page "Agents" of the shell',
    }),
});

/** Whether a tool reads or acts, and when it asks. For one whose source doesn't say so, or says it wrong. */
const BEHAVIOUR_SETTINGS = {
    shape: z.enum(["request", "action"]).optional(),
    asks_when: AsksWhenSchema.optional(),
    /** The name of both until 2027. */
    effect: z
        .undefined({
            invalid_type_error: "is now asks_when: never, tainted or always. For a tool that only reads, set shape: request",
        })
        .optional(),
};

const ToolOverrideSchema = z
    .object({
        ...BEHAVIOUR_SETTINGS,
        labels: z.array(CapabilityLabelSchema).optional(),
        tiers: z.record(z.string().min(1), DisclosureTierSpecSchema).optional(),
        tier_order: z.array(z.string().min(1)).optional(),
        input_constraints: JsonSchemaSchema.optional(),
        agent_access: AgentAccessSchema.optional(),
    })
    .strict();

type ToolOverride = z.infer<typeof ToolOverrideSchema>;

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
                ...BEHAVIOUR_SETTINGS,
            })
            .strict()
            .optional(),
        overrides: z.record(z.string().min(1), ToolOverrideSchema).optional(),
    })
    .strict();
export type ServerConfig = z.infer<typeof ServerConfigSchema>;

/** The source of the capabilities that the user's own units offer. */
export const UNITS = "units";

/** The source of what wyco offers units itself. */
export const CORE = "core";

/** Code imports from `@wyco/<source>`, so no server can have the name of a module of wyco's own. */
const RESERVED = [UNITS, CORE];

const WycoYamlSchema = z
    .object({
        servers: z
            .record(
                z.string().min(1).refine((name) => !RESERVED.includes(name), "wyco uses this name itself"),
                ServerConfigSchema,
            )
            .default({}),
    })
    .strict();
export type WycoYamlConfig = z.infer<typeof WycoYamlSchema>;

/** Starts a call. Unsubscribing from an observable cancels it. Only units look at which unit calls. */
export type CapabilityInvoker = (input: unknown, caller?: Caller) => Observable<unknown> | Promise<unknown>;

/** What sets some capabilities apart from the others. */
export interface CapabilityTraits {
    /** What it belongs to, if only one app at a time may change that. */
    device?: DeviceControl;
    /** It means nothing to an agent, which is not there to be told or to listen. */
    onlyForUnits?: boolean;
    /** Set for a unit that has one run for all who use it. */
    program?: SharedProgram;
}

/** Following a program starts it, unless that could change something. Then it has to be started on purpose. */
export interface SharedProgram {
    canChange: boolean;
    /** What it sends while it runs, and null while it doesn't. Never starts it. Missing if nothing runs units. */
    read?: () => Observable<unknown>;
}

export interface RegisteredCapability extends CapabilityTraits {
    /** With the user's settings and wyco's guesses. */
    descriptor: CapabilityDescriptor;
    /** Without the settings. */
    assumed: Assumed;
    /** Without either. */
    declared: Declared & Pick<CapabilityDescriptor, "tiers">;
    inputConstraints?: JsonSchema;
    /** The user keeps agents from calling it themselves. */
    isDeniedToAgents: boolean;
    invoker?: CapabilityInvoker;
}

/** Where to look up what a unit wants to use. Not always the registry: some of it may still wait. */
export type FindCapability = (id: string) => RegisteredCapability | undefined;

/** A capability as its source describes it, and how to call it. */
export interface OfferedCapability extends CapabilityTraits {
    descriptor: CapabilityDescriptor;
    declared: Declared;
    invoker: CapabilityInvoker;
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

/** What a source says, with wyco's guesses where it says nothing. */
export type Assumed = Pick<CapabilityDescriptor, "labels" | "shape" | "asks_when">;

/** What a source itself says about a capability. The rest of its descriptor is wyco's guess. */
export type Declared = Pick<Assumed, "labels"> & Partial<Assumed>;

/** For tools whose source says nothing about what they return, or where their input goes. */
export const CAUTIOUS_LABELS: readonly CapabilityLabel[] = ["sensitive", "untrusted", "external"];

function assume(descriptor: CapabilityDescriptor, declared: Declared): Assumed {
    const isUnlabelled = !descriptor.attested && descriptor.labels.length === 0;
    const guessed = isUnlabelled ? CAUTIOUS_LABELS : descriptor.labels;
    return {
        labels: [...new Set([...declared.labels, ...guessed])],
        shape: descriptor.shape,
        ...(descriptor.asks_when ? { asks_when: descriptor.asks_when } : {}),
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

/** Whether a tool reads or acts. */
function shapeFor(
    assumed: Assumed,
    declared: Declared,
    config: ServerConfig | undefined,
    override: ToolOverride | undefined,
): CapabilityShape {
    if (assumed.shape === "stream") {
        return "stream";
    }
    // What is set for all tools doesn't turn one into a read whose source says that it acts
    const usual = declared.shape === "action" ? "action" : config?.defaults?.shape;
    return override?.shape ?? usual ?? assumed.shape;
}

/** When an action with these labels asks. */
function asksWhenFor(
    labels: readonly CapabilityLabel[],
    assumed: Assumed,
    declared: Declared,
    config: ServerConfig | undefined,
    override: ToolOverride | undefined,
): AsksWhen {
    const usual = strictestAsksWhen(declared.asks_when, config?.defaults?.asks_when ?? assumed.asks_when);
    const asksWhen = override?.asks_when ?? usual ?? "tainted";
    // It could carry private data out
    return asksWhen === "never" && labels.includes("external") ? "tainted" : asksWhen;
}

/** Throws if the user set something for one tool that can't be. */
function refuseImpossible(
    id: string,
    override: ToolOverride | undefined,
    { labels, shape }: Assumed,
): void {
    const refuse = (reason: string) => {
        throw new Error(`wyco.yaml: "${id}" ${reason}`);
    };
    if (override?.shape && shape !== override.shape) {
        refuse("is a stream, so its shape can't be set");
    }
    if (override?.asks_when && shape !== "action") {
        refuse("only reads, and only an action has asks_when. Set shape: action too if it does something");
    }
    if (override?.asks_when === "never" && labels.includes("external")) {
        refuse("sends its input outside this computer, so its asks_when can't be never");
    }
}

function isSameButWording(a: RegisteredCapability | undefined, b: RegisteredCapability | undefined): boolean {
    const meaning = ({ descriptor, assumed, declared, program }: RegisteredCapability) => ({
        descriptor: { ...descriptor, description: undefined },
        assumed,
        declared,
        canChange: program?.canChange,
    });
    return a && b ? isDeepStrictEqual(meaning(a), meaning(b)) : a === b;
}

/**
 * Curated daemon capability registry.
 * - Stores validated CapabilityDescriptors and runtime invokers.
 * - Applies the user's `defaults` and `overrides` from `wyco.yaml`.
 */
export class CapabilityRegistry {
    private readonly entries = new Map<string, RegisteredCapability>();
    private readonly serverConfigs = new Map<string, ServerConfig>();
    private readonly connected = new Set<string>();
    private readonly changes = new Subject<ReadonlySet<string>>();

    /**
     * The IDs of the capabilities that a source describes differently since it was started again, or
     * no longer offers. Subscribers hear of it before any call goes to that source.
     */
    readonly changes$: Observable<ReadonlySet<string>> = this.changes.asObservable();

    loadConfig(config: WycoYamlConfig): void {
        for (const [serverId, srvCfg] of Object.entries(config.servers)) {
            this.serverConfigs.set(serverId, srvCfg);
        }
    }

    getServerConfigs(): ReadonlyMap<string, ServerConfig> {
        return this.serverConfigs;
    }

    /**
     * The user's settings in `wyco.yaml` for one capability, applied to what its source says now or
     * said when it was approved:
     * - `private` answers whether the source returns private data. It cannot take back what the
     *   source declared.
     * - `defaults` add labels, and take the place of what wyco guessed about what a tool does. They
     *   never lower what the source declared.
     * - `overrides` name one tool, so they are the last word on it.
     */
    settingsFor(
        { id, source }: { id: string; source: string },
        assumed: Assumed,
        declared: Declared,
    ): CapabilitySettings {
        const config = this.serverConfigs.get(source);
        const override = this.overrideFor(source, id);
        const labels = override?.labels ?? labelsFor(assumed, declared, config);
        const shape = shapeFor(assumed, declared, config, override);
        const asksWhen = asksWhenFor(labels, assumed, declared, config, override);

        return {
            labels,
            shape,
            ...(shape === "action" ? { asks_when: asksWhen } : {}),
            tiers: override?.tiers ?? {},
            inputConstraints: override?.input_constraints,
        };
    }

    /** Registers a capability with the user's settings for it. */
    register(
        rawDescriptor: CapabilityDescriptor,
        invoker?: CapabilityInvoker,
        declared: Declared = rawDescriptor,
        traits: CapabilityTraits = {},
    ): CapabilityDescriptor {
        const registered = { ...this.describe(rawDescriptor, invoker, declared), ...traits };
        this.connected.add(rawDescriptor.server_id);
        this.entries.set(rawDescriptor.id, registered);
        return registered.descriptor;
    }

    /** What a capability would be registered as. */
    describe(
        rawDescriptor: CapabilityDescriptor,
        invoker?: CapabilityInvoker,
        declared: Declared = rawDescriptor,
    ): RegisteredCapability {
        const { id, server_id: source } = rawDescriptor;
        const override = this.overrideFor(source, id);
        const assumed = assume(rawDescriptor, declared);
        const { labels, shape, asks_when, ...settings } = this.settingsFor({ id, source }, assumed, declared);
        refuseImpossible(id, override, { labels, shape });

        const tiers = { ...rawDescriptor.tiers, ...settings.tiers };
        const tierOrder =
            override?.tier_order ??
            placeTiers(rawDescriptor.tier_order, { tiers, output_schema: rawDescriptor.output_schema });

        const validated = CapabilityDescriptorSchema.parse({
            ...rawDescriptor,
            labels,
            shape,
            asks_when,
            tiers,
            tier_order: tierOrder,
        });

        return {
            descriptor: validated,
            assumed,
            declared: { ...declared, tiers: rawDescriptor.tiers },
            inputConstraints: settings.inputConstraints,
            isDeniedToAgents: override?.agent_access === "deny",
            invoker,
        };
    }

    /** Registers what a source offers when wyco starts. Throws on a mistake in the user's settings. */
    connect(source: string, offered: readonly OfferedCapability[]): CapabilityDescriptor[] {
        this.connected.add(source);
        return offered.map(({ descriptor, invoker, declared, ...traits }) =>
            this.register(descriptor, invoker, declared, traits),
        );
    }

    /**
     * Takes over what a source offers after it was started again. Here, a mistake in the settings only
     * costs the capability it is about.
     */
    replace(source: string, offered: readonly OfferedCapability[]): void {
        const offeredNow = () =>
            new Map([...this.entries].filter(([, { descriptor }]) => descriptor.server_id === source));

        const before = offeredNow();
        for (const id of before.keys()) {
            this.entries.delete(id);
        }

        for (const { descriptor, invoker, declared, ...traits } of offered) {
            const other = this.entries.get(descriptor.id)?.descriptor.server_id;
            if (other) {
                console.error(`wyco: "${source}" now offers "${descriptor.id}" too, which stays with "${other}"`);
                continue;
            }
            try {
                this.register(descriptor, invoker, declared, traits);
            } catch (err) {
                const reason = err instanceof Error ? err.message : String(err);
                console.error(`wyco: source "${source}" can't offer "${descriptor.id}" any more: ${reason}`);
            }
        }

        const after = offeredNow();
        const ids = [...new Set([...before.keys(), ...after.keys()])];
        const changed = ids.filter((id) => !isSameButWording(before.get(id), after.get(id)));
        if (changed.length > 0) {
            this.changes.next(new Set(changed));
        }
    }

    readonly get: FindCapability = (id) => this.entries.get(id);

    /** Whether a source has said what it offers, so that what is missing is gone and not offline. */
    isConnected(source: string): boolean {
        return this.connected.has(source);
    }

    /** Everything that only one app at a time may change. */
    devices(): DeviceControl[] {
        return [...new Set([...this.entries.values()].flatMap(({ device }) => device ?? []))];
    }

    descriptorsMap(): Map<string, CapabilityDescriptor> {
        const map = new Map<string, CapabilityDescriptor>();
        for (const [id, entry] of this.entries.entries()) {
            map.set(id, entry.descriptor);
        }
        return map;
    }

    /** What the sources offer. Units are listed by themselves, with what they use and whether they run. */
    catalogue(): CapabilityDescriptor[] {
        return [...this.entries.values()]
            .filter(({ descriptor }) => descriptor.server_id !== UNITS)
            .map(({ descriptor }) => structuredClone(descriptor));
    }

    /** The capabilities that the user keeps agents from calling, by ID. */
    deniedToAgents(): string[] {
        return [...this.entries].filter(([, { isDeniedToAgents }]) => isDeniedToAgents).map(([id]) => id);
    }

    attestation(): BoundaryAttestation {
        const count = this.catalogue().length;
        return {
            governed_capabilities: count,
            ambient_warning: `wyco governs ${count} registered capability(ies). Ambient harness channels (direct filesystem, shell, or browser access outside wyco) are not blocked or observed. An agent with shell access as your OS user may be able to read wyco's own files and credentials.`,
            attested_at: Date.now(),
        };
    }

    private overrideFor(serverId: string, id: string) {
        const overrides = this.serverConfigs.get(serverId)?.overrides;
        const toolName = id.startsWith(`${serverId}.`) ? id.slice(serverId.length + 1) : id;
        return overrides?.[toolName] ?? overrides?.[id];
    }
}
