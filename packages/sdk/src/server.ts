import readline from "node:readline";
import {
    CapabilityDescriptorSchema,
    type CapabilityDescriptor,
    type CapabilityEffect,
    type CapabilityLabel,
    type CapabilityShape,
    type DisclosureTierSpec,
} from "@wyco/core";
import { z } from "zod";
import { zodToJsonSchema } from "./zod-json-schema.js";

export interface CapabilityContext {
    signal: AbortSignal;
}

export type TierInput = DisclosureTierSpec | "*";

export interface CapabilityDefinition<
    I extends z.ZodTypeAny = z.ZodTypeAny,
    O extends z.ZodTypeAny = z.ZodTypeAny,
> {
    readonly name: string;
    readonly description: string;
    readonly shape: CapabilityShape;
    readonly labels: readonly CapabilityLabel[];
    readonly effect: CapabilityEffect;
    readonly input: I;
    readonly output: O;
    readonly tiers: Record<string, DisclosureTierSpec>;
    readonly tierOrder: readonly string[];
    readonly handler: (
        input: z.infer<I>,
        ctx: CapabilityContext,
    ) => Promise<z.infer<O>> | AsyncIterable<z.infer<O>>;
}

export interface CapabilityConfig<
    I extends z.ZodTypeAny,
    O extends z.ZodTypeAny,
> {
    description: string;
    shape?: CapabilityShape;
    labels?: readonly CapabilityLabel[];
    effect?: CapabilityEffect;
    input: I;
    output: O;
    tiers?: Record<string, TierInput>;
    tierOrder?: readonly string[];
    handler: (
        input: z.infer<I>,
        ctx: CapabilityContext,
    ) => Promise<z.infer<O>> | AsyncIterable<z.infer<O>>;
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

/**
 * Defines a typed wyco capability with Zod input/output schemas, disclosure tiers,
 * DIFC labels, effect class, and plain-data handler.
 */
export function capability<I extends z.ZodTypeAny, O extends z.ZodTypeAny>(
    name: string,
    config: CapabilityConfig<I, O>,
): CapabilityDefinition<I, O> {
    const { tiers, tierOrder } = normalizeTiers(config.tiers, config.tierOrder);
    return {
        name,
        description: config.description,
        shape: config.shape ?? "request",
        labels: config.labels ?? [],
        effect: config.effect ?? "none",
        input: config.input,
        output: config.output,
        tiers,
        tierOrder,
        handler: config.handler,
    };
}

interface JsonRpcRequest {
    jsonrpc: "2.0";
    id?: string | number | null;
    method: string;
    params?: Record<string, unknown>;
}

export interface ServeOptions {
    input?: NodeJS.ReadableStream;
    output?: NodeJS.WritableStream;
}

export interface WycoServerOptions {
    description: string;
    version?: string;
}

interface RegisteredEntry {
    def: CapabilityDefinition;
    descriptor: CapabilityDescriptor;
}

/**
 * Local MCP + wyco capability server built with `@wyco/sdk`.
 * Serves standard stdio MCP (`initialize`, `tools/list`, `tools/call`) enriched with
 * `_meta.wyco` metadata + `wyco/stream.*` notifications for `shape: "stream"` capabilities.
 */
export class WycoServer {
    readonly id: string;
    readonly description: string;
    readonly version: string;

    private readonly capabilities = new Map<string, RegisteredEntry>();
    private readonly byFullId = new Map<string, RegisteredEntry>();
    private readonly activeStreams = new Map<string, AbortController>();

    constructor(id: string, opts: WycoServerOptions) {
        this.id = id;
        this.description = opts.description;
        this.version = opts.version ?? "0.1.0";
    }

    register<I extends z.ZodTypeAny, O extends z.ZodTypeAny>(
        def: CapabilityDefinition<I, O>,
    ): this {
        const fullId = def.name.startsWith(`${this.id}.`) ? def.name : `${this.id}.${def.name}`;
        const descriptor = CapabilityDescriptorSchema.parse({
            id: fullId,
            server_id: this.id,
            description: def.description,
            shape: def.shape,
            labels: [...def.labels],
            effect: def.effect,
            input_schema: zodToJsonSchema(def.input),
            output_schema: zodToJsonSchema(def.output),
            tiers: def.tiers,
            tier_order: [...def.tierOrder],
            attested: true,
        });

        const entry: RegisteredEntry = {
            def: def as unknown as CapabilityDefinition,
            descriptor,
        };
        this.capabilities.set(def.name, entry);
        this.byFullId.set(fullId, entry);
        return this;
    }

    descriptors(): CapabilityDescriptor[] {
        return [...this.capabilities.values()].map((e) => structuredClone(e.descriptor));
    }

    async invoke(
        nameOrId: string,
        rawInput: unknown,
        signal?: AbortSignal,
    ): Promise<unknown> {
        const entry = this.capabilities.get(nameOrId) ?? this.byFullId.get(nameOrId);
        if (!entry) {
            throw new Error(`Unknown capability "${nameOrId}" on server "${this.id}"`);
        }
        const parsedInput = entry.def.input.parse(rawInput ?? {});
        const controller = new AbortController();
        const effectiveSignal = signal ?? controller.signal;
        return entry.def.handler(parsedInput, { signal: effectiveSignal });
    }

    /**
     * Serves capabilities over stdio NDJSON MCP (JSON-RPC 2.0).
     * Resolves when the input stream closes.
     */
    async serve(opts: ServeOptions = {}): Promise<void> {
        const input = opts.input ?? process.stdin;
        const output = opts.output ?? process.stdout;

        const send = (payload: Record<string, unknown>) => {
            output.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
        };

        const rl = readline.createInterface({ input, crlfDelay: Infinity });

        await new Promise<void>((resolve) => {
            rl.on("line", (line) => {
                const trimmed = line.trim();
                if (!trimmed) return;
                void this.handleLine(trimmed, send);
            });
            rl.on("close", () => {
                for (const ctrl of this.activeStreams.values()) {
                    ctrl.abort();
                }
                this.activeStreams.clear();
                resolve();
            });
        });
    }

    private async handleLine(
        line: string,
        send: (payload: Record<string, unknown>) => void,
    ): Promise<void> {
        let msg: JsonRpcRequest;
        try {
            msg = JSON.parse(line) as JsonRpcRequest;
        } catch {
            send({ id: null, error: { code: -32700, message: "Parse error" } });
            return;
        }

        const id = msg.id ?? null;

        try {
            switch (msg.method) {
                case "initialize": {
                    send({
                        id,
                        result: {
                            protocolVersion: "2025-06-18",
                            capabilities: {
                                tools: { listChanged: false },
                                experimental: { wycoStreams: true },
                            },
                            serverInfo: {
                                name: this.id,
                                version: this.version,
                                description: this.description,
                            },
                        },
                    });
                    return;
                }

                case "notifications/initialized":
                    return;

                case "tools/list": {
                    const tools = [...this.capabilities.values()].map(({ def, descriptor }) => ({
                        name: def.name,
                        description: descriptor.description,
                        inputSchema: descriptor.input_schema,
                        outputSchema: descriptor.output_schema,
                        annotations: {
                            readOnlyHint: descriptor.effect === "none",
                            destructiveHint: descriptor.effect === "destructive",
                            openWorldHint: descriptor.labels.includes("external"),
                        },
                        _meta: {
                            wyco: {
                                id: descriptor.id,
                                server_id: descriptor.server_id,
                                shape: descriptor.shape,
                                labels: descriptor.labels,
                                effect: descriptor.effect,
                                tiers: descriptor.tiers,
                                tier_order: descriptor.tier_order,
                                attested: true,
                            },
                        },
                    }));
                    send({ id, result: { tools } });
                    return;
                }

                case "tools/call": {
                    const name = String(msg.params?.name ?? "");
                    const args = msg.params?.arguments ?? {};
                    const result = await this.invoke(name, args);

                    // If a stream capability is called via standard one-shot tools/call,
                    // yield its first emission cleanly so standard MCP clients work too.
                    let finalValue = result;
                    if (
                        result !== null &&
                        typeof result === "object" &&
                        Symbol.asyncIterator in result
                    ) {
                        const iter = (result as AsyncIterable<unknown>)[Symbol.asyncIterator]();
                        const first = await iter.next();
                        await iter.return?.();
                        finalValue = first.value;
                    }

                    send({
                        id,
                        result: {
                            content: [{ type: "text", text: JSON.stringify(finalValue) }],
                            structuredContent: finalValue,
                        },
                    });
                    return;
                }

                case "wyco/stream.subscribe": {
                    const streamId = String(msg.params?.stream_id ?? "");
                    const name = String(msg.params?.name ?? "");
                    const args = msg.params?.arguments ?? {};
                    if (!streamId) {
                        send({ id, error: { code: -32602, message: "stream_id is required" } });
                        return;
                    }

                    const controller = new AbortController();
                    this.activeStreams.set(streamId, controller);

                    const iterableOrPromise = await this.invoke(name, args, controller.signal);
                    send({ id, result: { stream_id: streamId, subscribed: true } });

                    void (async () => {
                        try {
                            if (
                                iterableOrPromise !== null &&
                                typeof iterableOrPromise === "object" &&
                                Symbol.asyncIterator in iterableOrPromise
                            ) {
                                for await (const item of iterableOrPromise as AsyncIterable<unknown>) {
                                    if (controller.signal.aborted) break;
                                    send({
                                        method: "wyco/stream.emit",
                                        params: { stream_id: streamId, value: item },
                                    });
                                }
                            } else {
                                send({
                                    method: "wyco/stream.emit",
                                    params: { stream_id: streamId, value: iterableOrPromise },
                                });
                            }
                            if (!controller.signal.aborted) {
                                send({
                                    method: "wyco/stream.complete",
                                    params: { stream_id: streamId },
                                });
                            }
                        } catch (err) {
                            if (!controller.signal.aborted) {
                                send({
                                    method: "wyco/stream.error",
                                    params: {
                                        stream_id: streamId,
                                        message: err instanceof Error ? err.message : String(err),
                                    },
                                });
                            }
                        } finally {
                            this.activeStreams.delete(streamId);
                        }
                    })();
                    return;
                }

                case "wyco/stream.cancel": {
                    const streamId = String(msg.params?.stream_id ?? "");
                    const ctrl = this.activeStreams.get(streamId);
                    if (ctrl) {
                        ctrl.abort();
                        this.activeStreams.delete(streamId);
                    }
                    if (id !== null) {
                        send({ id, result: { cancelled: Boolean(ctrl) } });
                    }
                    return;
                }

                default: {
                    if (id !== null) {
                        send({
                            id,
                            error: { code: -32601, message: `Method not found: ${msg.method}` },
                        });
                    }
                }
            }
        } catch (err) {
            if (id !== null) {
                send({
                    id,
                    error: {
                        code: -32000,
                        message: err instanceof Error ? err.message : String(err),
                    },
                });
            }
        }
    }
}

export function createServer(id: string, opts: WycoServerOptions): WycoServer {
    return new WycoServer(id, opts);
}
