import type {
    AsksWhen,
    CapabilityLabel,
    CapabilityShape,
    DisclosureTierSpec,
} from "@wyco/core";
import { z } from "zod";

export interface CapabilityContext {
    /** Aborted when nobody waits for the result any more. wyco does not abort an action it started. */
    signal: AbortSignal;
}

export type TierInput = DisclosureTierSpec | "*";

type NoInput = z.ZodObject<Record<never, never>>;

type Handler<I extends z.ZodTypeAny, Result> = (ctx: CapabilityContext, arg: z.infer<I>) => Result;

interface CommonConfig<I extends z.ZodTypeAny> {
    description: string;
    labels?: readonly CapabilityLabel[];
    /** Leave out if it takes no input. */
    input?: I;
}

interface OutputConfig<O extends z.ZodTypeAny> {
    output: O;
    tiers?: Record<string, TierInput>;
    tierOrder?: readonly string[];
}

export interface RequestConfig<O extends z.ZodTypeAny, I extends z.ZodTypeAny = NoInput>
    extends CommonConfig<I>,
        OutputConfig<O> {
    handler: Handler<I, Promise<z.infer<O>>>;
}

export interface StreamConfig<O extends z.ZodTypeAny, I extends z.ZodTypeAny = NoInput>
    extends CommonConfig<I>,
        OutputConfig<O> {
    handler: Handler<I, AsyncIterable<z.infer<O>>>;
}

interface ActionRules {
    /**
     * When wyco asks the user before the call. Left out, it is `tainted`.
     * - `never`: a mistake would annoy nobody, such as with the light. Not for one that is `external`.
     * - `tainted`: if the caller can read text from outside, which could be steering it.
     * - `always`: each time, whoever calls. For what can't be undone.
     *
     * The user can set another one in `wyco.yaml`.
     */
    asksWhen?: AsksWhen;
}

/** For an action with nothing to return. The caller still learns when it is done, or that it failed. */
export interface ActionConfig<I extends z.ZodTypeAny = NoInput> extends CommonConfig<I>, ActionRules {
    output?: undefined;
    tiers?: undefined;
    tierOrder?: undefined;
    handler: Handler<I, void | Promise<void>>;
}

/** For an action that returns something as well. */
export interface AnsweringActionConfig<O extends z.ZodTypeAny, I extends z.ZodTypeAny = NoInput>
    extends CommonConfig<I>,
        OutputConfig<O>,
        ActionRules {
    handler: Handler<I, Promise<z.infer<O>>>;
}

export interface ControlConfig<S extends z.ZodTypeAny> {
    /** What the user calls what this server controls, such as "the light". */
    device: string;
    /** What `save` returns, with all that `restore` needs. */
    state: S;
    /** Called before an app gets it. */
    save: (ctx: CapabilityContext) => Promise<z.infer<S>>;
    /** Called once an app is done with it. */
    restore: (ctx: CapabilityContext, state: z.infer<S>) => Promise<void>;
}

/** What `request`, `stream`, `action` and `control` make, ready to register with a server. */
export interface CapabilityDefinition {
    readonly name: string;
    readonly description: string;
    readonly shape: CapabilityShape;
    readonly labels: readonly CapabilityLabel[];
    /** Only from `action`. */
    readonly asksWhen?: AsksWhen;
    readonly input: z.ZodTypeAny;
    readonly output: z.ZodTypeAny;
    readonly tiers: Record<string, DisclosureTierSpec>;
    readonly tierOrder: readonly string[];
    /** Only from `control`: what one app at a time is in control of. */
    readonly device?: string;
    /** Runs the handler. Whatever its shape, the result is a sequence. That of an action without an output is one `null`. */
    readonly run: (ctx: CapabilityContext, arg: unknown) => AsyncIterable<unknown>;
}

/** Reads one value. If it matters that the call happened, and not only what it returned, use `action`. */
export function request<O extends z.ZodTypeAny, I extends z.ZodTypeAny = NoInput>(
    name: string,
    config: RequestConfig<O, I>,
): CapabilityDefinition {
    return {
        ...describe(name, config),
        ...normalizeTiers(config.tiers, config.tierOrder),
        shape: "request",
        output: config.output,
        run: async function* (ctx, arg) {
            yield await config.handler(ctx, arg);
        },
    };
}

/** Reads any number of values, until it ends or nobody listens any more. */
export function stream<O extends z.ZodTypeAny, I extends z.ZodTypeAny = NoInput>(
    name: string,
    config: StreamConfig<O, I>,
): CapabilityDefinition {
    return {
        ...describe(name, config),
        ...normalizeTiers(config.tiers, config.tierOrder),
        shape: "stream",
        output: config.output,
        run: (ctx, arg) => config.handler(ctx, arg),
    };
}

/**
 * Does something. Use it whenever it matters that the call happened, and not only what it returned: also for a
 * picture from the webcam, or a request that costs money.
 */
export function action<I extends z.ZodTypeAny = NoInput>(
    name: string,
    config: ActionConfig<I>,
): CapabilityDefinition;
export function action<O extends z.ZodTypeAny, I extends z.ZodTypeAny = NoInput>(
    name: string,
    config: AnsweringActionConfig<O, I>,
): CapabilityDefinition;
export function action(name: string, config: ActionConfig | AnsweringActionConfig<z.ZodTypeAny>): CapabilityDefinition {
    const { asksWhen = "tainted", output, handler } = config;
    return {
        ...describe(name, config),
        ...normalizeTiers(config.tiers, config.tierOrder),
        shape: "action",
        asksWhen,
        output: output ?? z.null(),
        run: async function* (ctx, arg) {
            const result: unknown = await handler(ctx, arg as Record<never, never>);
            yield output ? result : null;
        },
    };
}

/**
 * Lets only one app at a time change what a server controls, for servers where two apps would only overwrite
 * each other. wyco decides which one that is, with the user, and refuses the actions of all
 * others. Without this, all apps may make changes at the same time.
 *
 * Offer how it is set as a `stream` as well, so that an app hears it when another one changes it.
 */
export function control<S extends z.ZodTypeAny>(config: ControlConfig<S>): CapabilityDefinition {
    const { device, state, save, restore } = config;
    return {
        ...action("control", {
            description: `Says how ${device} is set. With \`restore\`, sets it like that again.`,
            input: z.object({ restore: state.optional() }),
            output: state.nullable(),
            handler: async (ctx, { restore: saved }) => {
                if (saved === undefined) {
                    return save(ctx);
                }
                await restore(ctx, saved);
                return null;
            },
        }),
        device,
    };
}

function describe<I extends z.ZodTypeAny>(name: string, config: CommonConfig<I>) {
    return {
        name,
        description: config.description,
        labels: config.labels ?? [],
        input: config.input ?? z.object({}),
    };
}

function normalizeTiers(
    rawTiers?: Record<string, TierInput>,
    explicitOrder?: readonly string[],
): { tiers: Record<string, DisclosureTierSpec>; tierOrder: string[] } {
    if (!rawTiers || Object.keys(rawTiers).length === 0) {
        return {
            tiers: { full: { reduce: "full" } },
            tierOrder: ["full"],
        };
    }

    const tiers: Record<string, DisclosureTierSpec> = {};
    for (const [k, v] of Object.entries(rawTiers)) {
        tiers[k] = v === "*" ? { reduce: "full" } : v;
    }

    const tierOrder = explicitOrder ? [...explicitOrder] : Object.keys(tiers);
    return { tiers, tierOrder };
}
