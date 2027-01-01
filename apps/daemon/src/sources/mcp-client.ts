import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import readline from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
    CapabilityDescriptorSchema,
    lineReader,
    parseMessage,
    type CapabilityDescriptor,
    type AsksWhen,
    type CapabilityLabel,
    type CapabilityShape,
    type DisclosureTierSpec,
    type JsonSchema,
} from "@wyco/core";
import { defer, from, lastValueFrom, Observable, switchMap, timeout, type Subscriber } from "rxjs";
import { DeviceControl, DeviceNameSchema } from "../gate/control.js";
import { DeviceChoices } from "../gate/device-choices.js";
import {
    CAUTIOUS_LABELS,
    type CapabilityRegistry,
    type Declared,
    type OfferedCapability,
    type ServerConfig,
} from "./registry.js";

interface PendingRequest {
    resolve: (val: unknown) => void;
    reject: (err: Error) => void;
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
            asks_when?: AsksWhen;
            tiers?: Record<string, DisclosureTierSpec>;
            tier_order?: string[];
            attested?: boolean;
            /** One app at a time is in control of this. The tool saves and restores how it is set. */
            device?: string;
        };
    };
}

/** One part of a tool's answer: text, or something else such as an image. */
interface McpContent {
    type: string;
    text?: string;
}

/** Text that is JSON stands for the value it describes. */
function valueOf(part: McpContent): unknown {
    if (part.type !== "text" || part.text === undefined) {
        return part;
    }
    try {
        return JSON.parse(part.text);
    } catch {
        return part.text;
    }
}

/**
 * The environment variables a source inherits from the daemon: what programs need to start, find
 * their folders and reach the network. A child process would otherwise get all of them, including
 * keys meant for other sources. Never add a key here: a source names its own in `wyco.yaml`, under
 * `secrets`, and other settings under `env`.
 *
 * This is not a sandbox. A source runs as the same OS user and can read that user's files, and
 * proxy addresses are passed on with any password in them.
 */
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
class StdioMcpConnection {
    readonly serverId: string;
    private readonly proc: ChildProcessWithoutNullStreams;
    private readonly pending = new Map<number, PendingRequest>();
    private readonly streams = new Map<string, Subscriber<unknown>>();
    private nextId = 1;
    private closed = false;
    private lastStderr: string[] = [];
    private readonly secretValues: string[];

    constructor(
        serverId: string,
        config: ServerConfig,
        cwd: string | undefined,
        secrets: Record<string, string>,
        onStop: (reason: string) => void,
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

        this.proc.stdout.on("data", lineReader((line) => this.handleMessage(line)));

        // Unread stderr would eventually block the server, and it explains failed starts
        readline.createInterface({ input: this.proc.stderr }).on("line", (raw) => {
            const line = this.redact(raw);
            this.lastStderr = [...this.lastStderr, line].slice(-20);
            console.error(`[${serverId}] ${line}`);
        });

        // A write to a server that just exited must not take the daemon down
        this.proc.stdin.on("error", () => {});

        const onEnd = (reason: string) => {
            // Closing it on purpose is not news
            if (!this.closed) {
                this.closed = true;
                onStop(reason);
            }
            const err = new Error(`MCP server "${serverId}" ${reason}`);
            for (const req of this.pending.values()) {
                req.reject(err);
            }
            this.pending.clear();
            const streams = [...this.streams.values()];
            this.streams.clear();
            for (const stream of streams) {
                stream.complete();
            }
        };
        this.proc.on("error", (err) => onEnd(`could not start: ${err.message}`));
        this.proc.on("exit", (code) => {
            const end = () => onEnd(`exited (code ${code ?? "signal"})`);
            const timer = setTimeout(end, LAST_WORDS_MS);
            this.proc.once("close", () => {
                clearTimeout(timer);
                end();
            });
        });
    }

    get isClosed(): boolean {
        return this.closed;
    }

    /** The line of recent stderr most likely to explain a failure. */
    failureHint(): string | undefined {
        return this.lastStderr.find((l) => /error/i.test(l)) ?? this.lastStderr.at(-1);
    }

    lastLine(): string | undefined {
        return this.lastStderr.at(-1);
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
        const tools: McpToolEntry[] = [];
        let cursor: string | undefined;
        do {
            const page = (await this.request("tools/list", cursor ? { cursor } : {})) as {
                tools?: McpToolEntry[];
                nextCursor?: string;
            };
            tools.push(...(page.tools ?? []));
            cursor = page.nextCursor;
        } while (cursor);
        return tools;
    }

    /** Calls a tool when subscribed to, and cancels the call if the subscriber leaves first. */
    callTool(name: string, args: unknown): Observable<unknown> {
        return new Observable((subscriber) => {
            const abort = new AbortController();
            this.callToolOnce(name, args, abort.signal).then(
                (value) => {
                    subscriber.next(value);
                    subscriber.complete();
                },
                (err) => subscriber.error(err),
            );
            return () => abort.abort();
        });
    }

    /** Follows a stream while subscribed to. */
    subscribeStream(name: string, args: unknown): Observable<unknown> {
        return new Observable((subscriber) => {
            const streamId = `st_${crypto.randomUUID()}`;
            this.streams.set(streamId, subscriber);

            this.request("wyco/stream.subscribe", {
                stream_id: streamId,
                name,
                arguments: args ?? {},
            }).catch((err: Error) => {
                this.streams.delete(streamId);
                subscriber.error(err);
            });

            return () => {
                // Already gone if the source ended it
                if (this.streams.delete(streamId)) {
                    this.notify("wyco/stream.cancel", { stream_id: streamId });
                }
            };
        });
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

    /** Errors often quote the request, key included, and end up in logs and views. */
    private redact(text: string): string {
        return this.secretValues.reduce(
            (out, value) =>
                out.replaceAll(value, "[key]").replaceAll(encodeURIComponent(value), "[key]"),
            text,
        );
    }

    private async callToolOnce(name: string, args: unknown, signal: AbortSignal): Promise<unknown> {
        const params = { name, arguments: args ?? {} };
        const res = (await this.request("tools/call", params, signal)) as {
            structuredContent?: unknown;
            content?: McpContent[];
            isError?: boolean;
        };
        const content = res.content ?? [];

        if (res.isError) {
            // MCP reports a failed tool as a normal reply. As data, it would reach a view as a value
            const text = content.flatMap((part) => part.text ?? []).join("\n");
            throw new Error(this.redact(text || `"${name}" failed`));
        }
        if (res.structuredContent !== undefined) {
            return res.structuredContent;
        }

        // Some servers send a list as one part for each item
        const values = content.map(valueOf);
        return values.length === 1 ? values[0] : values;
    }

    private request(
        method: string,
        params: Record<string, unknown>,
        signal?: AbortSignal,
    ): Promise<unknown> {
        if (this.closed) {
            return Promise.reject(new Error(`MCP connection "${this.serverId}" is closed`));
        }
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            const msg = JSON.stringify({ jsonrpc: "2.0", id, method, params });
            this.proc.stdin.write(`${msg}\n`);

            const cancel = () => {
                // Already gone if it was answered
                if (this.pending.delete(id)) {
                    this.notify("notifications/cancelled", { requestId: id });
                    reject(new Error(`"${method}" was cancelled`));
                }
            };
            signal?.addEventListener("abort", cancel, { once: true });
        });
    }

    private notify(method: string, params: Record<string, unknown>): void {
        if (this.closed) {
            return;
        }
        const msg = JSON.stringify({ jsonrpc: "2.0", method, params });
        this.proc.stdin.write(`${msg}\n`);
    }

    /**
     * Servers can ask things too, and number their questions by themselves. wyco only says that it
     * is still there. It offered nothing else when it connected.
     */
    private answer(id: unknown, method: string): void {
        if (this.closed) {
            return;
        }
        const reply =
            method === "ping"
                ? { result: {} }
                : { error: { code: -32601, message: `Method not found: ${method}` } };
        this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...reply })}\n`);
    }

    private handleMessage(raw: string): void {
        const msg = parseMessage(raw);
        if (!msg) {
            return;
        }

        const isRequest = typeof msg.method === "string" && msg.id !== undefined;
        if (isRequest) {
            this.answer(msg.id, msg.method as string);
            return;
        }

        if (typeof msg.id === "number") {
            const pending = this.pending.get(msg.id);
            if (!pending) {
                return;
            }
            this.pending.delete(msg.id);
            if (msg.error && typeof msg.error === "object") {
                const { message } = msg.error as { message?: unknown };
                pending.reject(new Error(typeof message === "string" ? this.redact(message) : "MCP RPC error"));
            } else {
                pending.resolve(msg.result);
            }
            return;
        }

        if (typeof msg.method === "string") {
            const params = (msg.params ?? {}) as Record<string, unknown>;
            const streamId = typeof params.stream_id === "string" ? params.stream_id : "";
            const stream = this.streams.get(streamId);
            if (!stream) {
                return;
            }

            if (msg.method === "wyco/stream.emit") {
                stream.next(params.value);
            } else if (msg.method === "wyco/stream.complete") {
                this.streams.delete(streamId);
                stream.complete();
            } else if (msg.method === "wyco/stream.error") {
                this.streams.delete(streamId);
                const { message } = params;
                stream.error(new Error(typeof message === "string" ? this.redact(message) : "MCP stream error"));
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
function inlineRefs(root: JsonSchema): JsonSchema {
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

/** What a tool without wyco's words says that it does. Undefined if it says nothing about that. */
function behaviourHinted({ readOnlyHint, destructiveHint }: NonNullable<McpToolEntry["annotations"]> = {}):
    | Pick<CapabilityDescriptor, "shape" | "asks_when">
    | undefined {
    if (destructiveHint) {
        return { shape: "action", asks_when: "always" };
    }
    if (readOnlyHint) {
        return { shape: "request" };
    }
    // A tool that says it is not one of these may still change something
    const saysSo = readOnlyHint === false || destructiveHint === false;
    return saysSo ? { shape: "action", asks_when: "tainted" } : undefined;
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
        const shape = wycoMeta.shape ?? "request";
        // An action without an output returns nothing
        const outputSchema = tool.outputSchema ?? (shape === "action" ? { type: "null" } : {});
        return {
            id,
            server_id: serverId,
            description: tool.description ?? "",
            shape,
            labels: wycoMeta.labels ?? [],
            ...(shape === "action" ? { asks_when: wycoMeta.asks_when ?? "tainted" } : {}),
            input_schema: inlineRefs(tool.inputSchema ?? { type: "object", properties: {} }),
            output_schema: inlineRefs(outputSchema),
            tiers,
            tier_order: wycoMeta.tier_order ?? Object.keys(tiers),
            attested: wycoMeta.attested ?? true,
        };
    }

    // Brownfield MCP server: map standard MCP ToolAnnotations with fail-closed defaults
    const ann = tool.annotations;
    const labels = CAUTIOUS_LABELS.filter(
        (label) => label !== "external" || ann?.openWorldHint !== false,
    );

    return {
        id: `${serverId}.${tool.name}`,
        server_id: serverId,
        description: tool.description ?? "",
        labels,
        ...(behaviourHinted(ann) ?? { shape: "action", asks_when: "tainted" }),
        input_schema: inlineRefs(tool.inputSchema ?? { type: "object", properties: {} }),
        output_schema: inlineRefs(tool.outputSchema ?? {}),
        tiers: { full: { reduce: "full" } },
        tier_order: ["full"],
        attested: false,
    };
}

/** What a tool's source says about it, without the guesses that `mcpToolToDescriptor` adds. */
function declaredBy(tool: McpToolEntry): Declared {
    const wycoMeta = tool._meta?.wyco;
    if (wycoMeta) {
        const { labels = [], shape, asks_when } = wycoMeta;
        return { labels, ...(shape ? { shape } : {}), ...(asks_when ? { asks_when } : {}) };
    }
    return { labels: tool.annotations?.openWorldHint ? ["external"] : [], ...behaviourHinted(tool.annotations) };
}

export interface SourceStatus {
    id: string;
    /** Set when the source could not be started. */
    error?: string;
    /** Why it is not running, although it was. The next call starts it again. */
    stopped?: string;
    /** The user has not said whether it returns private data, so wyco assumes that it does. */
    privacy_unknown?: true;
    /** Names of keys the source asks for that are not saved. */
    missing_secrets?: string[];
}

const CONNECT_TIMEOUT_MS = 20_000;
/** A program may call again and again, and starting a server can be slow and costly. */
const RESTART_PAUSE_MS = 5_000;
/**
 * How long to read on after a server has ended, as its last line often says why. Something it
 * started can hold the pipe open for much longer.
 */
const LAST_WORDS_MS = 500;

/** A device can be slow, but one that never answers must not keep apps waiting for good. */
const DEVICE_TIMEOUT_MS = 60_000;
/** How long wyco waits at its end for the devices to be as they were. */
const LAST_RESTORE_MS = 5_000;

/** Whether a tool still is what the user and the agents were shown. Its wording may differ. */
function isSameTool(before: McpToolEntry, now: McpToolEntry | undefined): boolean {
    return isDeepStrictEqual(
        { ...before, description: undefined },
        { ...now, description: undefined },
    );
}

/** One source, and the process it runs in. If that stops, the next call starts another. */
class McpSource {
    /** Why it is not running, although it was. */
    stopped?: string;
    private connection?: StdioMcpConnection;
    private tools = new Map<string, McpToolEntry>();
    /** Goes up when it offers something else than before. Null until it has started once. */
    private version: number | null = null;
    private starting?: Promise<StdioMcpConnection>;
    private restartAfter = 0;
    private isShutDown = false;
    /** Who may change what it controls. Goes on when the source is started again. */
    private control?: DeviceControl;

    constructor(
        private readonly id: string,
        private readonly config: ServerConfig,
        private readonly cwd: string | undefined,
        private readonly secrets: Record<string, string>,
        private readonly deviceChoices: DeviceChoices,
        /** Hears what it offers each time it was started again, before any call goes to it. */
        private readonly onRestart: (source: McpSource, tools: McpToolEntry[]) => void,
    ) {}

    async start(): Promise<McpToolEntry[]> {
        await this.running();
        return [...this.tools.values()];
    }

    /** What the registry needs of each tool. */
    offer(tools: readonly McpToolEntry[]): OfferedCapability[] {
        const { version } = this;
        const controlTool = tools.find((tool) => tool._meta?.wyco?.device !== undefined);
        // For wyco itself. No app calls it
        const device = controlTool && this.controlWith(controlTool);
        const others = tools.filter((tool) => tool !== controlTool);
        return others.map((tool) => {
            const descriptor = mcpToolToDescriptor(this.id, tool);
            const { shape } = descriptor;
            return {
                descriptor,
                declared: declaredBy(tool),
                invoker: (input) => this.call({ name: tool.name, shape, version }, input),
                device,
            };
        });
    }

    async shutdown(): Promise<void> {
        if (this.control) {
            await Promise.race([this.control.close(), sleep(LAST_RESTORE_MS, undefined, { ref: false })]);
        }
        this.isShutDown = true;
        await this.connection?.close();
    }

    /** The one there is, or a new one that saves and restores with this tool. */
    private controlWith({ name: tool, _meta }: McpToolEntry): DeviceControl {
        const ask = async (input: object) => {
            const connection = await this.running();
            return lastValueFrom(connection.callTool(tool, input).pipe(timeout(DEVICE_TIMEOUT_MS)));
        };
        this.control ??= new DeviceControl(
            this.id,
            {
                name: DeviceNameSchema.parse(_meta!.wyco!.device),
                save: () => ask({}),
                restore: (saved) => ask({ restore: saved }),
            },
            this.deviceChoices,
        );
        return this.control;
    }

    /**
     * Runs a tool. A call that is lost with its server is not repeated. One that waited for the server
     * to start again was allowed by what that said before. If any of it changed, the caller may no
     * longer make this call, even if its own tool is the same.
     */
    private call(
        { name, shape, version }: { name: string; shape: CapabilityShape; version: number | null },
        input: unknown,
    ): Observable<unknown> {
        return defer(() => from(this.running())).pipe(
            switchMap((connection) => {
                if (version !== this.version) {
                    throw new Error(`"${this.id}" changed when it was started again, so "${name}" was not called`);
                }
                if (shape === "stream") {
                    return connection.subscribeStream(name, input);
                }
                return connection.callTool(name, input);
            }),
        );
    }

    /** The running process, or a new one. Calls that arrive together share it. */
    private async running(): Promise<StdioMcpConnection> {
        // First, because until then nobody has compared its tools
        if (this.starting) {
            return this.starting;
        }
        if (this.connection && !this.connection.isClosed) {
            return this.connection;
        }
        if (this.isShutDown) {
            throw new Error(`MCP connection "${this.id}" is closed`);
        }
        if (Date.now() < this.restartAfter) {
            throw new Error(`Source "${this.id}" stopped: ${this.stopped}`);
        }

        this.starting = this.open().finally(() => {
            this.starting = undefined;
        });
        return this.starting;
    }

    private async open(): Promise<StdioMcpConnection> {
        const connection = new StdioMcpConnection(
            this.id,
            this.config,
            this.cwd,
            this.secrets,
            (reason) => {
                const lastWords = connection.lastLine();
                this.stopped = lastWords ? `${reason}: ${lastWords}` : reason;
                console.error(`wyco: source "${this.id}" ${reason}`);
            },
        );
        this.connection = connection;

        let timer: NodeJS.Timeout | undefined;
        try {
            const tools = await Promise.race([
                connection.initialize().then(() => connection.listTools()),
                new Promise<never>((_, reject) => {
                    timer = setTimeout(
                        () => reject(new Error("did not answer in time")),
                        CONNECT_TIMEOUT_MS,
                    );
                }),
            ]);
            // A mistake in one of them would keep wyco from starting later, without saying whose it is
            for (const tool of tools) {
                CapabilityDescriptorSchema.parse(mcpToolToDescriptor(this.id, tool));
                DeviceNameSchema.optional().parse(tool._meta?.wyco?.device);
            }
            const isSame =
                tools.length === this.tools.size &&
                tools.every((tool) => isSameTool(tool, this.tools.get(tool.name)));
            const isRestart = this.version !== null;
            this.tools = new Map(tools.map((tool) => [tool.name, tool]));
            this.version = (this.version ?? 0) + (isSame ? 0 : 1);
            this.stopped = undefined;
            if (isRestart) {
                this.onRestart(this, tools);
            }
            return connection;
        } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            this.stopped = connection.failureHint() ?? reason;
            this.restartAfter = Date.now() + RESTART_PAUSE_MS;
            await connection.close();
            throw err;
        } finally {
            clearTimeout(timer);
        }
    }
}

/** Whether the user still has to say if a source returns private data. Its author may have done so. */
function isPrivacyUnknown(config: ServerConfig, tools: readonly McpToolEntry[]): boolean {
    const isAnswered =
        config.private !== undefined || config.defaults?.labels?.includes("sensitive") === true;
    return !isAnswered && tools.some((tool) => !tool._meta?.wyco);
}

/**
 * Spawns all configured `wyco.yaml` servers, discovers their capabilities over stdio MCP,
 * and registers live request & streaming invokers into the daemon's `CapabilityRegistry`.
 */
export class McpServerManager {
    private readonly running = new Map<string, McpSource>();
    private readonly failures = new Map<string, string>();
    private readonly missing = new Map<string, string[]>();
    private readonly privacyUnknown = new Set<string>();
    private configured: string[] = [];

    constructor(private readonly deviceChoices = new DeviceChoices()) {}

    /** Every configured source, for the Trusted Shell, in the order of `wyco.yaml`. */
    sources(): SourceStatus[] {
        const sources: SourceStatus[] = [
            ...[...this.running].map(([id, { stopped }]) => ({ id, ...(stopped ? { stopped } : {}) })),
            ...[...this.failures].map(([id, error]) => ({ id, error })),
        ];

        for (const source of sources) {
            const missing = this.missing.get(source.id);
            if (missing) {
                source.missing_secrets = missing;
            }
            if (this.privacyUnknown.has(source.id)) {
                source.privacy_unknown = true;
            }
        }

        const position = (source: SourceStatus) => this.configured.indexOf(source.id);
        return sources.sort((a, b) => position(a) - position(b));
    }

    async connectAll(
        registry: CapabilityRegistry,
        cwd?: string,
        lookup: (name: string) => string | undefined = (name) => process.env[name],
    ): Promise<CapabilityDescriptor[]> {
        this.configured = [...registry.getServerConfigs()].map(([id]) => id);
        // One broken source must not stop the others, or the daemon
        const found = await Promise.all(
            [...registry.getServerConfigs()].map(async ([serverId, config]) => {
                const secrets = this.secretsFor(serverId, config, lookup);
                const source = new McpSource(serverId, config, cwd, secrets, this.deviceChoices, (restarted, tools) =>
                    registry.replace(serverId, restarted.offer(tools)),
                );
                try {
                    const tools = await source.start();
                    this.running.set(serverId, source);
                    if (isPrivacyUnknown(config, tools)) {
                        this.privacyUnknown.add(serverId);
                    }
                    return { serverId, offered: source.offer(tools) };
                } catch (err) {
                    const reason = err instanceof Error ? err.message : String(err);
                    this.failures.set(serverId, source.stopped ?? reason);
                    console.error(`wyco: source "${serverId}" is unavailable: ${reason}`);
                    return null;
                }
            }),
        );

        // Configuration mistakes, such as an unknown tier in agent_access, still stop the daemon
        return found.flatMap((source) =>
            source ? registry.connect(source.serverId, source.offered) : [],
        );
    }

    async shutdown(): Promise<void> {
        await Promise.all([...this.running.values()].map((source) => source.shutdown()));
        this.running.clear();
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
}
