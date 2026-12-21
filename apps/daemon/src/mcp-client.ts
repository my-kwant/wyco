import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import readline from "node:readline";
import type {
    CapabilityDescriptor,
    CapabilityEffect,
    CapabilityLabel,
    CapabilityShape,
    DisclosureTierSpec,
    JsonSchema,
} from "@wyco/core";
import type { CapabilityRegistry, ServerConfig } from "./registry.js";

interface PendingRequest {
    resolve: (val: unknown) => void;
    reject: (err: Error) => void;
}

interface StreamQueue {
    items: unknown[];
    ended: boolean;
    error: Error | null;
    waiters: Array<() => void>;
}

interface McpToolEntry {
    name: string;
    description?: string;
    inputSchema?: JsonSchema;
    outputSchema?: JsonSchema;
    annotations?: {
        readOnlyHint?: boolean;
        destructiveHint?: boolean;
        openWorldHint?: boolean;
    };
    _meta?: {
        wyco?: {
            id?: string;
            server_id?: string;
            shape?: CapabilityShape;
            labels?: CapabilityLabel[];
            effect?: CapabilityEffect;
            tiers?: Record<string, DisclosureTierSpec>;
            tier_order?: string[];
            attested?: boolean;
        };
    };
}

/**
 * Stdio JSON-RPC 2.0 MCP client managed by the wyco daemon.
 * Supports both `@wyco/sdk` servers (`_meta.wyco` + `wyco/stream.*`) and brownfield
 * third-party MCP servers (auto-mapping MCP `ToolAnnotations` + `outputSchema`).
 */
export class StdioMcpConnection {
    readonly serverId: string;
    private readonly proc: ChildProcessWithoutNullStreams;
    private readonly pending = new Map<number, PendingRequest>();
    private readonly streams = new Map<string, StreamQueue>();
    private nextId = 1;
    private closed = false;

    constructor(serverId: string, config: ServerConfig, cwd?: string) {
        this.serverId = serverId;
        const [cmd, ...args] = config.command;
        this.proc = spawn(cmd, args, {
            cwd,
            env: { ...process.env, ...config.env },
            stdio: ["pipe", "pipe", "pipe"],
        });

        const rl = readline.createInterface({ input: this.proc.stdout, crlfDelay: Infinity });
        rl.on("line", (line) => {
            const trimmed = line.trim();
            if (!trimmed) return;
            this.handleMessage(trimmed);
        });

        this.proc.on("exit", (code) => {
            this.closed = true;
            const err = new Error(`MCP server "${serverId}" exited (code ${code ?? "signal"})`);
            for (const req of this.pending.values()) {
                req.reject(err);
            }
            this.pending.clear();
            for (const q of this.streams.values()) {
                q.ended = true;
                q.waiters.splice(0).forEach((w) => w());
            }
            this.streams.clear();
        });
    }

    async initialize(): Promise<void> {
        await this.request("initialize", {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "wyco-daemon", version: "0.1.0" },
        });
        this.notify("notifications/initialized", {});
    }

    async listTools(): Promise<McpToolEntry[]> {
        const res = (await this.request("tools/list", {})) as { tools?: McpToolEntry[] };
        return res.tools ?? [];
    }

    async callTool(name: string, args: unknown): Promise<unknown> {
        const res = (await this.request("tools/call", {
            name,
            arguments: args ?? {},
        })) as {
            structuredContent?: unknown;
            content?: Array<{ type: string; text?: string }>;
        };

        if ("structuredContent" in res && res.structuredContent !== undefined) {
            return res.structuredContent;
        }
        const firstText = res.content?.find((c) => c.type === "text")?.text;
        if (firstText !== undefined) {
            try {
                return JSON.parse(firstText);
            } catch {
                return firstText;
            }
        }
        return res;
    }

    subscribeStream(name: string, args: unknown, signal?: AbortSignal): AsyncIterable<unknown> {
        const streamId = `st_${crypto.randomUUID()}`;
        const queue: StreamQueue = {
            items: [],
            ended: false,
            error: null,
            waiters: [],
        };
        this.streams.set(streamId, queue);

        const cancelUpstream = () => {
            if (!this.closed) {
                this.notify("wyco/stream.cancel", { stream_id: streamId });
            }
            queue.ended = true;
            queue.waiters.splice(0).forEach((w) => w());
            this.streams.delete(streamId);
        };

        if (signal) {
            if (signal.aborted) {
                cancelUpstream();
            } else {
                signal.addEventListener("abort", cancelUpstream, { once: true });
            }
        }

        const startPromise = this.request("wyco/stream.subscribe", {
            stream_id: streamId,
            name,
            arguments: args ?? {},
        }).catch((err: Error) => {
            queue.error = err;
            queue.ended = true;
            queue.waiters.splice(0).forEach((w) => w());
        });

        return {
            async *[Symbol.asyncIterator]() {
                await startPromise;
                try {
                    while (true) {
                        while (queue.items.length > 0) {
                            yield queue.items.shift();
                        }
                        if (queue.error) {
                            throw queue.error;
                        }
                        if (queue.ended) {
                            return;
                        }
                        await new Promise<void>((resolve) => {
                            queue.waiters.push(resolve);
                        });
                    }
                } finally {
                    signal?.removeEventListener("abort", cancelUpstream);
                    cancelUpstream();
                }
            },
        };
    }

    async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        this.proc.stdin.end();
        this.proc.kill("SIGTERM");
        await new Promise<void>((resolve) => {
            const t = setTimeout(() => {
                this.proc.kill("SIGKILL");
                resolve();
            }, 1500);
            this.proc.once("exit", () => {
                clearTimeout(t);
                resolve();
            });
        });
    }

    private request(method: string, params: Record<string, unknown>): Promise<unknown> {
        if (this.closed) {
            return Promise.reject(new Error(`MCP connection "${this.serverId}" is closed`));
        }
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            const msg = JSON.stringify({ jsonrpc: "2.0", id, method, params });
            this.proc.stdin.write(`${msg}\n`);
        });
    }

    private notify(method: string, params: Record<string, unknown>): void {
        if (this.closed) return;
        const msg = JSON.stringify({ jsonrpc: "2.0", method, params });
        this.proc.stdin.write(`${msg}\n`);
    }

    private handleMessage(raw: string): void {
        let msg: Record<string, unknown>;
        try {
            msg = JSON.parse(raw) as Record<string, unknown>;
        } catch {
            return;
        }

        if (typeof msg.id === "number") {
            const pending = this.pending.get(msg.id);
            if (!pending) return;
            this.pending.delete(msg.id);
            if (msg.error && typeof msg.error === "object") {
                const errObj = msg.error as { message?: string };
                pending.reject(new Error(errObj.message ?? "MCP RPC error"));
            } else {
                pending.resolve(msg.result);
            }
            return;
        }

        if (typeof msg.method === "string") {
            const params = (msg.params ?? {}) as Record<string, unknown>;
            const streamId = typeof params.stream_id === "string" ? params.stream_id : "";
            const queue = this.streams.get(streamId);
            if (!queue) return;

            if (msg.method === "wyco/stream.emit") {
                queue.items.push(params.value);
                queue.waiters.splice(0).forEach((w) => w());
            } else if (msg.method === "wyco/stream.complete") {
                queue.ended = true;
                queue.waiters.splice(0).forEach((w) => w());
                this.streams.delete(streamId);
            } else if (msg.method === "wyco/stream.error") {
                queue.error = new Error(String(params.message ?? "MCP stream error"));
                queue.ended = true;
                queue.waiters.splice(0).forEach((w) => w());
                this.streams.delete(streamId);
            }
        }
    }
}

/**
 * Converts a discovered MCP tool entry (from either `@wyco/sdk` or a brownfield MCP server)
 * into a raw CapabilityDescriptor before `wyco.yaml` overrides are applied.
 */
export function mcpToolToDescriptor(
    serverId: string,
    tool: McpToolEntry,
): CapabilityDescriptor {
    const wycoMeta = tool._meta?.wyco;
    if (wycoMeta) {
        const id = wycoMeta.id ?? `${serverId}.${tool.name}`;
        const tiers = wycoMeta.tiers ?? { full: { reduce: "full" } };
        return {
            id,
            server_id: serverId,
            description: tool.description ?? "",
            shape: wycoMeta.shape ?? "request",
            labels: wycoMeta.labels ?? [],
            effect: wycoMeta.effect ?? "none",
            input_schema: tool.inputSchema ?? { type: "object", properties: {} },
            output_schema: tool.outputSchema ?? {},
            tiers,
            tier_order: wycoMeta.tier_order ?? Object.keys(tiers),
            attested: wycoMeta.attested ?? true,
        };
    }

    // Brownfield MCP server: map standard MCP ToolAnnotations with fail-closed defaults
    const ann = tool.annotations;
    const effect: CapabilityEffect = ann?.destructiveHint
        ? "destructive"
        : ann?.readOnlyHint
          ? "none"
          : "mutating";
    const labels: CapabilityLabel[] =
        ann?.openWorldHint === false ? ["untrusted"] : ["untrusted", "external"];

    return {
        id: `${serverId}.${tool.name}`,
        server_id: serverId,
        description: tool.description ?? "",
        shape: "request",
        labels,
        effect,
        input_schema: tool.inputSchema ?? { type: "object", properties: {} },
        output_schema: tool.outputSchema ?? {},
        tiers: { full: { reduce: "full" } },
        tier_order: ["full"],
        attested: false,
    };
}

/**
 * Spawns all configured `wyco.yaml` servers, discovers their capabilities over stdio MCP,
 * and registers live request & streaming invokers into the daemon's `CapabilityRegistry`.
 */
export class McpServerManager {
    private readonly connections = new Map<string, StdioMcpConnection>();

    async connectAll(registry: CapabilityRegistry, cwd?: string): Promise<CapabilityDescriptor[]> {
        const discovered: CapabilityDescriptor[] = [];

        for (const [serverId, cfg] of registry.getServerConfigs().entries()) {
            const conn = new StdioMcpConnection(serverId, cfg, cwd);
            await conn.initialize();
            this.connections.set(serverId, conn);

            const tools = await conn.listTools();
            for (const tool of tools) {
                const rawDesc = mcpToolToDescriptor(serverId, tool);
                const invoker =
                    rawDesc.shape === "stream"
                        ? (input: unknown, signal?: AbortSignal) =>
                              conn.subscribeStream(tool.name, input, signal)
                        : (input: unknown) => conn.callTool(tool.name, input);

                const registered = registry.register(rawDesc, invoker);
                discovered.push(registered);
            }
        }

        return discovered;
    }

    async shutdown(): Promise<void> {
        await Promise.all([...this.connections.values()].map((c) => c.close()));
        this.connections.clear();
    }
}
