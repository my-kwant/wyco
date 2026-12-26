import type {
    CapabilityEffect,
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
    /** Set this if it changes something as well as answering. */
    effect?: CapabilityEffect;
    handler: Handler<I, Promise<z.infer<O>>>;
}

export interface StreamConfig<O extends z.ZodTypeAny, I extends z.ZodTypeAny = NoInput>
    extends CommonConfig<I>,
        OutputConfig<O> {
    handler: Handler<I, AsyncIterable<z.infer<O>>>;
}

export interface FireConfig<I extends z.ZodTypeAny = NoInput> extends CommonConfig<I> {
    /** Required, because an action without one would be treated as harmless. */
    effect: Exclude<CapabilityEffect, "none">;
    /** To return something, use `request` with an `effect`. */
    output?: never;
    handler: Handler<I, void | Promise<void>>;
}

/** What `request`, `stream` and `fire` make, ready to register with a server. */
export interface CapabilityDefinition {
    readonly name: string;
    readonly description: string;
    readonly shape: CapabilityShape;
    readonly labels: readonly CapabilityLabel[];
    readonly effect: CapabilityEffect;
    readonly input: z.ZodTypeAny;
    readonly output: z.ZodTypeAny;
    readonly tiers: Record<string, DisclosureTierSpec>;
    readonly tierOrder: readonly string[];
    /** Runs the handler. Whatever its shape, the result is a sequence, and `fire` ends with one `null`. */
    readonly run: (ctx: CapabilityContext, arg: unknown) => AsyncIterable<unknown>;
}

/** One question, one answer. */
export function request<O extends z.ZodTypeAny, I extends z.ZodTypeAny = NoInput>(
    name: string,
    config: RequestConfig<O, I>,
): CapabilityDefinition {
    return {
        ...describe(name, config),
        ...normalizeTiers(config.tiers, config.tierOrder),
        shape: "request",
        effect: config.effect ?? "none",
        output: config.output,
        run: async function* (ctx, arg) {
            yield await config.handler(ctx, arg);
        },
    };
}

/** Any number of values, until it ends or nobody listens any more. */
export function stream<O extends z.ZodTypeAny, I extends z.ZodTypeAny = NoInput>(
    name: string,
    config: StreamConfig<O, I>,
): CapabilityDefinition {
    return {
        ...describe(name, config),
        ...normalizeTiers(config.tiers, config.tierOrder),
        shape: "stream",
        effect: "none",
        output: config.output,
        run: (ctx, arg) => config.handler(ctx, arg),
    };
}

/** An action with nothing to return. The caller still learns when it is done, or that it failed. */
export function fire<I extends z.ZodTypeAny = NoInput>(
    name: string,
    config: FireConfig<I>,
): CapabilityDefinition {
    return {
        ...describe(name, config),
        ...normalizeTiers(),
        shape: "fire",
        effect: config.effect,
        output: z.null(),
        run: async function* (ctx, arg) {
            await config.handler(ctx, arg);
            yield null;
        },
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
