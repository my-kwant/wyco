import {
    CapabilityDescriptorSchema,
    lineReader,
    parseMessage,
    returnsNothing,
    type CapabilityDescriptor,
} from "@wyco/core";
import type { CapabilityDefinition } from "./capability.js";
import { outputSchemaOf, zodToJsonSchema } from "./zod-json-schema.js";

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
    private readonly activeCalls = new Map<string | number, AbortController>();

    constructor(id: string, opts: WycoServerOptions) {
        this.id = id;
        this.description = opts.description;
        this.version = opts.version ?? "0.1.0";
    }

    register(def: CapabilityDefinition): this {
        const fullId = def.name.startsWith(`${this.id}.`) ? def.name : `${this.id}.${def.name}`;
        const descriptor = CapabilityDescriptorSchema.parse({
            id: fullId,
            server_id: this.id,
            description: def.description,
            shape: def.shape,
            labels: [...def.labels],
            ...(def.asksWhen === undefined ? {} : { asks_when: def.asksWhen }),
            input_schema: zodToJsonSchema(def.input, "input"),
            output_schema: outputSchemaOf(def.output),
            tiers: def.tiers,
            tier_order: [...def.tierOrder],
            attested: true,
        });

        const entry: RegisteredEntry = { def, descriptor };
        this.capabilities.set(def.name, entry);
        this.byFullId.set(fullId, entry);
        return this;
    }

    descriptors(): CapabilityDescriptor[] {
        return [...this.capabilities.values()].map((e) => structuredClone(e.descriptor));
    }

    /** Starts a capability. Every shape gives a sequence: one value for a request or an action. */
    run(nameOrId: string, rawInput: unknown, signal: AbortSignal): AsyncIterable<unknown> {
        const entry = this.capabilities.get(nameOrId) ?? this.byFullId.get(nameOrId);
        if (!entry) {
            throw new Error(`Unknown capability "${nameOrId}" on server "${this.id}"`);
        }
        return entry.def.run({ signal }, entry.def.input.parse(rawInput ?? {}));
    }

    /** Runs a capability for one value. A stream is stopped after its first. */
    async invoke(nameOrId: string, rawInput: unknown, signal?: AbortSignal): Promise<unknown> {
        const done = new AbortController();
        const either = signal ? AbortSignal.any([signal, done.signal]) : done.signal;
        try {
            for await (const value of this.run(nameOrId, rawInput, either)) {
                return value;
            }
            throw new Error(`"${nameOrId}" ended without a value`);
        } finally {
            done.abort();
        }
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

        await new Promise<void>((resolve) => {
            input.on("data", lineReader((line) => void this.handleLine(line, send)));
            input.on("end", () => {
                for (const ctrl of [...this.activeStreams.values(), ...this.activeCalls.values()]) {
                    ctrl.abort();
                }
                this.activeStreams.clear();
                this.activeCalls.clear();
                resolve();
            });
        });
    }

    private async handleLine(
        line: string,
        send: (payload: Record<string, unknown>) => void,
    ): Promise<void> {
        const msg = parseMessage(line) as JsonRpcRequest | null;
        if (!msg) {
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
                        // MCP only takes a schema for an object
                        ...(returnsNothing(descriptor) ? {} : { outputSchema: descriptor.output_schema }),
                        annotations: {
                            readOnlyHint: descriptor.shape !== "action",
                            destructiveHint: descriptor.asks_when === "always",
                            openWorldHint: descriptor.labels.includes("external"),
                        },
                        _meta: {
                            wyco: {
                                id: descriptor.id,
                                server_id: descriptor.server_id,
                                shape: descriptor.shape,
                                labels: descriptor.labels,
                                asks_when: descriptor.asks_when,
                                tiers: descriptor.tiers,
                                tier_order: descriptor.tier_order,
                                attested: true,
                                ...(def.device === undefined ? {} : { device: def.device }),
                            },
                        },
                    }));
                    send({ id, result: { tools } });
                    return;
                }

                case "tools/call": {
                    const name = String(msg.params?.name ?? "");
                    const args = msg.params?.arguments ?? {};
                    // JSON has no `undefined`, which a handler with an optional output may return
                    const value = (await this.callOnce(id, name, args)) ?? null;

                    send({
                        id,
                        result: {
                            content: [{ type: "text", text: JSON.stringify(value) }],
                            structuredContent: value,
                        },
                    });
                    return;
                }

                case "notifications/cancelled": {
                    const requestId = msg.params?.requestId;
                    if (typeof requestId === "string" || typeof requestId === "number") {
                        this.activeCalls.get(requestId)?.abort();
                    }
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
                    const values = this.run(name, args, controller.signal);
                    this.activeStreams.set(streamId, controller);
                    send({ id, result: { stream_id: streamId, subscribed: true } });

                    void (async () => {
                        try {
                            for await (const value of values) {
                                if (controller.signal.aborted) {
                                    break;
                                }
                                send({
                                    method: "wyco/stream.emit",
                                    params: { stream_id: streamId, value: value ?? null },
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

    /** Answers `tools/call`, which the caller can cancel by its id. */
    private async callOnce(
        id: string | number | null,
        name: string,
        args: unknown,
    ): Promise<unknown> {
        if (id === null) {
            return this.invoke(name, args);
        }

        const controller = new AbortController();
        this.activeCalls.set(id, controller);
        try {
            return await this.invoke(name, args, controller.signal);
        } finally {
            this.activeCalls.delete(id);
        }
    }
}

export function createServer(id: string, opts: WycoServerOptions): WycoServer {
    return new WycoServer(id, opts);
}
