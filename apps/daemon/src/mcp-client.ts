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

/** What a source inherits from the daemon. Anything else must be listed in `wyco.yaml`. */
const INHERITED_ENV = new Set(
    [
        "PATH HOME USER LOGNAME SHELL TERM LANG LANGUAGE LC_ALL LC_CTYPE TZ TMPDIR TMP TEMP",
        "XDG_CACHE_HOME XDG_CONFIG_HOME XDG_DATA_HOME XDG_RUNTIME_DIR",
        "HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY NODE_USE_ENV_PROXY",
        "NODE_EXTRA_CA_CERTS SSL_CERT_FILE SSL_CERT_DIR",
        "SYSTEMROOT SYSTEMDRIVE WINDIR COMSPEC PATHEXT USERPROFILE APPDATA LOCALAPPDATA PROGRAMFILES",
    ].flatMap((line) => line.split(" ")),
);

function inheritedEnv(): NodeJS.ProcessEnv {
    return Object.fromEntries(
        Object.entries(process.env).filter(([name]) => INHERITED_ENV.has(name.toUpperCase())),
    );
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
    private lastStderr: string[] = [];
    private readonly secretValues: string[];

    constructor(
        serverId: string,
        config: ServerConfig,
        cwd?: string,
        secrets: Record<string, string> = {},
    ) {
        this.serverId = serverId;
        // Very short values would blank out ordinary text
        this.secretValues = Object.values(secrets).filter((v) => v.length >= 6);
        const [cmd, ...args] = config.command;
        this.proc = spawn(cmd, args, {
            cwd,
            env: { ...inheritedEnv(), ...config.env, ...secrets },
            stdio: ["pipe", "pipe", "pipe"],
        });

        const rl = readline.createInterface({ input: this.proc.stdout, crlfDelay: Infinity });
        rl.on("line", (line) => {
            const trimmed = line.trim();
            if (!trimmed) {
                return;
            }
            this.handleMessage(trimmed);
        });

        // Unread stderr would eventually block the server, and it explains failed starts
        readline.createInterface({ input: this.proc.stderr }).on("line", (raw) => {
            const line = this.redact(raw);
            this.lastStderr = [...this.lastStderr, line].slice(-20);
            console.error(`[${serverId}] ${line}`);
        });

        // A write to a server that just exited must not take the daemon down
        this.proc.stdin.on("error", () => {});

        const onEnd = (reason: string) => {
            this.closed = true;
            const err = new Error(`MCP server "${serverId}" ${reason}`);
            for (const req of this.pending.values()) {
                req.reject(err);
            }
            this.pending.clear();
            for (const q of this.streams.values()) {
                q.ended = true;
                q.waiters.splice(0).forEach((w) => w());
            }
            this.streams.clear();
        };
        this.proc.on("error", (err) => onEnd(`could not start: ${err.message}`));
        this.proc.on("exit", (code) => onEnd(`exited (code ${code ?? "signal"})`));
    }

    /** Errors often quote the request, key included, and end up in logs and views. */
    private redact(text: string): string {
        return this.secretValues.reduce(
            (out, value) =>
                out.replaceAll(value, "[key]").replaceAll(encodeURIComponent(value), "[key]"),
            text,
        );
    }

    /** The line of recent stderr most likely to explain a failure. */
    failureHint(): string | undefined {
        return this.lastStderr.find((l) => /error/i.test(l)) ?? this.lastStderr.at(-1);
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
            isError?: boolean;
        };

        if (res.isError) {
            // MCP reports a failed tool as a normal reply. As data, it would reach a view as a value
            const text = res.content?.find((c) => c.type === "text")?.text;
            throw new Error(this.redact(text ?? `"${name}" failed`));
        }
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
        if (this.closed) {
            return;
        }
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
        if (this.closed) {
            return;
        }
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
            if (!pending) {
                return;
            }
            this.pending.delete(msg.id);
            if (msg.error && typeof msg.error === "object") {
                const errObj = msg.error as { message?: string };
                pending.reject(new Error(this.redact(errObj.message ?? "MCP RPC error")));
            } else {
                pending.resolve(msg.result);
            }
            return;
        }

        if (typeof msg.method === "string") {
            const params = (msg.params ?? {}) as Record<string, unknown>;
            const streamId = typeof params.stream_id === "string" ? params.stream_id : "";
            const queue = this.streams.get(streamId);
            if (!queue) {
                return;
            }

            if (msg.method === "wyco/stream.emit") {
                queue.items.push(params.value);
                queue.waiters.splice(0).forEach((w) => w());
            } else if (msg.method === "wyco/stream.complete") {
                queue.ended = true;
                queue.waiters.splice(0).forEach((w) => w());
                this.streams.delete(streamId);
            } else if (msg.method === "wyco/stream.error") {
                queue.error = new Error(
                    this.redact(String(params.message ?? "MCP stream error")),
                );
                queue.ended = true;
                queue.waiters.splice(0).forEach((w) => w());
                this.streams.delete(streamId);
            }
        }
    }
}

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null;
}

/** Finds what a reference within a schema points to, such as `#/$defs/User`. */
function resolvePointer(root: JsonSchema, ref: string): unknown {
    const keys = ref
        .split("/")
        .slice(1)
        .map((part) => decodeURIComponent(part).replaceAll("~1", "/").replaceAll("~0", "~"));

    let node: unknown = root;
    for (const key of keys) {
        if (!isObject(node) || !Object.hasOwn(node, key)) {
            return undefined;
        }
        node = node[key];
    }
    return node;
}

/**
 * Replaces references such as `{ "$ref": "#/$defs/User" }` with the schema they point to. Many MCP
 * servers write repeated shapes that way, and nothing after this point would follow them.
 */
export function inlineRefs(root: JsonSchema): JsonSchema {
    // Every use becomes a copy, so nested references could otherwise grow without end
    let budget = 20_000;

    /** `open` lists the references being followed, to notice a shape that contains itself. */
    const copy = (node: unknown, open: readonly string[]): unknown => {
        if (!isObject(node)) {
            return node;
        }

        budget--;
        if (budget < 0) {
            return {};
        }

        if (Array.isArray(node)) {
            return node.map((item) => copy(item, open));
        }
        if (typeof node.$ref !== "string") {
            return copyFields(node, open);
        }

        const { $ref: ref, ...siblings } = node;
        const own = copyFields(siblings, open);

        // A shape that contains itself is left open at the point where it repeats
        const canFollow = ref.startsWith("#/") && !open.includes(ref);
        if (!canFollow) {
            return own;
        }

        const target = copy(resolvePointer(root, ref), [...open, ref]);
        if (!isObject(target)) {
            return own;
        }
        return { ...target, ...own };
    };

    const copyFields = (node: Record<string, unknown>, open: readonly string[]) => {
        const fields = Object.entries(node).map(([key, value]) => [key, copy(value, open)]);
        return Object.fromEntries(fields) as Record<string, unknown>;
    };

    const { $defs: _defs, definitions: _definitions, ...schema } = root;
    return copy(schema, []) as JsonSchema;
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
            input_schema: inlineRefs(tool.inputSchema ?? { type: "object", properties: {} }),
            output_schema: inlineRefs(tool.outputSchema ?? {}),
            tiers,
            tier_order: wycoMeta.tier_order ?? Object.keys(tiers),
            attested: wycoMeta.attested ?? true,
        };
    }

    // Brownfield MCP server: map standard MCP ToolAnnotations with fail-closed defaults
    const ann = tool.annotations;
    let effect: CapabilityEffect = "mutating";
    if (ann?.destructiveHint) {
        effect = "destructive";
    } else if (ann?.readOnlyHint) {
        effect = "none";
    }

    const labels: CapabilityLabel[] =
        ann?.openWorldHint === false ? ["untrusted"] : ["untrusted", "external"];

    return {
        id: `${serverId}.${tool.name}`,
        server_id: serverId,
        description: tool.description ?? "",
        shape: "request",
        labels,
        effect,
        input_schema: inlineRefs(tool.inputSchema ?? { type: "object", properties: {} }),
        output_schema: inlineRefs(tool.outputSchema ?? {}),
        tiers: { full: { reduce: "full" } },
        tier_order: ["full"],
        attested: false,
    };
}

export interface SourceStatus {
    id: string;
    /** Set when the source could not be started. */
    error?: string;
    /** Names of keys the source asks for that are not saved. */
    missing_secrets?: string[];
}

const CONNECT_TIMEOUT_MS = 20_000;

/**
 * Spawns all configured `wyco.yaml` servers, discovers their capabilities over stdio MCP,
 * and registers live request & streaming invokers into the daemon's `CapabilityRegistry`.
 */
export class McpServerManager {
    private readonly connections = new Map<string, StdioMcpConnection>();
    private readonly failures = new Map<string, string>();
    private readonly missing = new Map<string, string[]>();
    private configured: string[] = [];

    /** Every configured source, for the Trusted Shell, in the order of `wyco.yaml`. */
    sources(): SourceStatus[] {
        const sources: SourceStatus[] = [
            ...[...this.connections.keys()].map((id) => ({ id })),
            ...[...this.failures].map(([id, error]) => ({ id, error })),
        ];

        for (const source of sources) {
            const missing = this.missing.get(source.id);
            if (missing) {
                source.missing_secrets = missing;
            }
        }

        const position = (source: SourceStatus) => this.configured.indexOf(source.id);
        return sources.sort((a, b) => position(a) - position(b));
    }

    /** Each source receives only the keys its own `secrets` list names. */
    private secretsFor(
        serverId: string,
        config: ServerConfig,
        lookup: (name: string) => string | undefined,
    ): Record<string, string> {
        const found: Record<string, string> = {};
        const missing: string[] = [];
        for (const name of config.secrets ?? []) {
            const value = lookup(name);
            if (value) {
                found[name] = value;
            } else {
                missing.push(name);
            }
        }
        if (missing.length > 0) {
            this.missing.set(serverId, missing);
            console.error(
                `wyco: source "${serverId}" needs ${missing.join(", ")}. Save with: pnpm secret ${missing[0]}`,
            );
        }
        for (const name of Object.keys(config.env ?? {})) {
            if (/(KEY|TOKEN|SECRET|PASSWORD)$/i.test(name)) {
                console.error(
                    `wyco: ${name} for "${serverId}" looks like a key written in wyco.yaml. List its name under "secrets" and save it with: pnpm secret ${name}`,
                );
            }
        }
        return found;
    }

    async connectAll(
        registry: CapabilityRegistry,
        cwd?: string,
        lookup: (name: string) => string | undefined = (name) => process.env[name],
    ): Promise<CapabilityDescriptor[]> {
        this.configured = [...registry.getServerConfigs()].map(([id]) => id);
        // One broken source must not stop the others, or the daemon
        const found = await Promise.all(
            [...registry.getServerConfigs()].map(async ([serverId, cfg]) => {
                let conn: StdioMcpConnection | undefined;
                let timer: NodeJS.Timeout | undefined;
                try {
                    const opened = (conn = new StdioMcpConnection(
                        serverId,
                        cfg,
                        cwd,
                        this.secretsFor(serverId, cfg, lookup),
                    ));
                    const tools = await Promise.race([
                        opened.initialize().then(() => opened.listTools()),
                        new Promise<never>((_, reject) => {
                            timer = setTimeout(
                                () => reject(new Error("did not answer in time")),
                                CONNECT_TIMEOUT_MS,
                            );
                        }),
                    ]);
                    this.connections.set(serverId, opened);
                    return { serverId, conn: opened, tools };
                } catch (err) {
                    const reason = err instanceof Error ? err.message : String(err);
                    this.failures.set(serverId, conn?.failureHint() ?? reason);
                    console.error(`wyco: source "${serverId}" is unavailable: ${reason}`);
                    await conn?.close();
                    return null;
                } finally {
                    clearTimeout(timer);
                }
            }),
        );

        // Configuration mistakes, such as an unknown tier in agent_access, still stop the daemon
        return found.flatMap((source) => {
            if (!source) {
                return [];
            }
            const { serverId, conn, tools } = source;
            return tools.map((tool) => {
                const rawDesc = mcpToolToDescriptor(serverId, tool);
                const invoker =
                    rawDesc.shape === "stream"
                        ? (input: unknown, signal?: AbortSignal) =>
                              conn.subscribeStream(tool.name, input, signal)
                        : (input: unknown) => conn.callTool(tool.name, input);
                return registry.register(rawDesc, invoker);
            });
        });
    }

    async shutdown(): Promise<void> {
        await Promise.all([...this.connections.values()].map((c) => c.close()));
        this.connections.clear();
    }
}
