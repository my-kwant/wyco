import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import type { CapabilityDescriptor } from "@wyco/core";

interface JsonRpcRequest {
    jsonrpc: "2.0";
    id?: string | number | null;
    method: string;
    params?: Record<string, unknown>;
}

export interface WycoMcpFrontendOptions {
    daemonUrl: string;
    sessionId?: string;
    fetchImpl?: typeof fetch;
    autoStartDaemon?: boolean;
}

const CORE_MCP_TOOLS = [
    {
        name: "wyco.catalogue",
        description:
            "List all wyco-governed capability schemas (including sensitive, mutating, and destructive capabilities) plus boundary attestation. Returns schemas ONLY (0 bytes of user data).",
        inputSchema: { type: "object", properties: {} },
    },
    {
        name: "wyco.list_apps",
        description:
            "Recall all installed/planned wyco Applications (id, name, purpose, lifecycle, capabilities, props_schema) so you can reuse, open, or extend existing local software across sessions. Returns metadata only (0 bytes of private runtime data).",
        inputSchema: { type: "object", properties: {} },
    },
    {
        name: "wyco.get_app",
        description:
            "Recall an existing Application's wyco.json manifest, source code (view.tsx / watcher.ts), generated .d.ts declarations, and agent-authored props so you can iterate on or repair it. Never returns private runtime emissions or gated error logs.",
        inputSchema: {
            type: "object",
            properties: {
                app_id: { type: "string", description: "Application ID from wyco.list_apps" },
            },
            required: ["app_id"],
        },
    },
    {
        name: "wyco.plan_app",
        description: [
            "Submit a wyco.json Application manifest. Validates capabilities/tiers and returns generated per-component @wyco/* .d.ts declarations.",
            "Manifest rules: top-level keys are strictly { id, name, version, purpose, capabilities, components }.",
            "capabilities[] entries: { id, tier, confirm?, max_calls_per_minute?, input_constraints? } (NO 'channel' key). Use capabilities: [] for pure agent-data views.",
            "components.view: { entry: 'view.tsx', runtime: 'browser_iframe', allowed_capabilities, allowed_streams?: ['watcher'], props_schema? }.",
            "components.watcher: { entry: 'watcher.ts', runtime: 'deno_worker', allowed_capabilities, output_schema (strict JSON Schema with additionalProperties: false) }.",
        ].join(" "),
        inputSchema: {
            type: "object",
            properties: {
                manifest: {
                    type: "object",
                    description: "Complete wyco.json ApplicationManifest object",
                },
            },
            required: ["manifest"],
        },
    },
    {
        name: "wyco.submit_source",
        description: [
            "Submit watcher.ts and/or view.tsx source code (and optional initial view props) for a planned application.",
            "Write vanilla TypeScript, vanilla React (export default function View(props)), and vanilla RxJS (export default Observable for watcher.ts — do not call .subscribe()) against the exact .d.ts returned by wyco.plan_app.",
            "Returns compiler diagnostics (0 bytes user data) or { ok: true, compiled, trusted_shell_url }.",
        ].join(" "),
        inputSchema: {
            type: "object",
            properties: {
                app_id: { type: "string" },
                watcher: { type: "string", description: "Vanilla RxJS watcher.ts source code" },
                view: { type: "string", description: "Vanilla React view.tsx source code" },
                props: {
                    type: "object",
                    description: "Optional initial props matching components.view.props_schema",
                },
            },
            required: ["app_id"],
        },
    },
    {
        name: "wyco.open_app",
        description:
            "Open and focus an already-approved wyco Application in the user's Trusted Shell, optionally passing updated props matching components.view.props_schema.",
        inputSchema: {
            type: "object",
            properties: {
                app_id: { type: "string", description: "Approved Application ID" },
                props: {
                    type: "object",
                    description: "Optional updated props for the view component",
                },
            },
            required: ["app_id"],
        },
    },
    {
        name: "wyco.invoke",
        description:
            "Invoke a governed capability directly with explicit disclosure tier and purpose. Use channel='view_only' to stream sensitive data straight to the user's Trusted Shell /view/json inspector (0 bytes returned to agent; no agent taint).",
        inputSchema: {
            type: "object",
            properties: {
                capability_id: { type: "string" },
                tier: { type: "string" },
                channel: { type: "string", enum: ["agent", "view_only"], default: "agent" },
                input: { type: "object", default: {} },
                purpose: { type: "string" },
            },
            required: ["capability_id", "purpose"],
        },
    },
    {
        name: "wyco.exposure_status",
        description: "Inspect this agent session's 2-bit DIFC ExposureState.",
        inputSchema: { type: "object", properties: {} },
    },
];

export function isDirectlyExposableCapability(cap: CapabilityDescriptor): boolean {
    return cap.effect === "none" && !cap.labels.includes("sensitive");
}

export function directToolNameForCapability(capabilityId: string): string {
    return `cap.${capabilityId}`;
}

function resolveLocalDaemonEntry(): string | null {
    const candidate = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        "../../daemon/dist/index.js",
    );
    return fs.existsSync(candidate) ? candidate : null;
}

/**
 * Stdio JSON-RPC 2.0 MCP front-end for external agent harnesses (Claude Code, Cursor,
 * Claude Desktop, Antigravity, etc.).
 * - Auto-starts the local wyco daemon if unreachable (when enabled).
 * - Exposes core planning/recall/consent tools plus auto-exposed non-sensitive read-only
 *   capabilities directly in `tools/list` (still routed through the daemon DIFC gate).
 * - Enforces zero-byte return on `channel: "view_only"`.
 */
export class WycoMcpFrontend {
    private readonly daemonUrl: string;
    private readonly fetchFn: typeof fetch;
    private readonly autoStartDaemon: boolean;
    private sessionId: string;
    private readonly directToolMap = new Map<string, string>();
    private daemonReadyChecked = false;

    constructor(opts: WycoMcpFrontendOptions) {
        this.daemonUrl = opts.daemonUrl.replace(/\/$/, "");
        this.fetchFn = opts.fetchImpl ?? fetch;
        this.autoStartDaemon = opts.autoStartDaemon ?? false;
        this.sessionId = opts.sessionId ?? process.env.WYCO_SESSION_ID ?? "sess_mcp_default";
    }

    async ensureDaemonRunning(): Promise<void> {
        if (!this.autoStartDaemon || this.daemonReadyChecked) return;
        this.daemonReadyChecked = true;

        try {
            const res = await this.fetchFn(`${this.daemonUrl}/health`, {
                signal: AbortSignal.timeout(1000),
            });
            if (res.ok) return;
        } catch {
            // Daemon not running yet; attempt local background launch
        }

        const daemonEntry = resolveLocalDaemonEntry();
        if (!daemonEntry) return;

        const url = new URL(this.daemonUrl);
        const port = url.port || "3000";
        const child = spawn(process.execPath, [daemonEntry], {
            detached: true,
            stdio: "ignore",
            env: {
                ...process.env,
                WYCO_PORT: port,
            },
        });
        child.unref();

        for (let i = 0; i < 20; i++) {
            await new Promise((r) => setTimeout(r, 200));
            try {
                const res = await this.fetchFn(`${this.daemonUrl}/health`, {
                    signal: AbortSignal.timeout(500),
                });
                if (res.ok) return;
            } catch {
                // still booting
            }
        }
    }

    async handleRequest(msg: JsonRpcRequest): Promise<Record<string, unknown> | null> {
        const id = msg.id ?? null;

        try {
            switch (msg.method) {
                case "initialize":
                    await this.ensureDaemonRunning();
                    return {
                        jsonrpc: "2.0",
                        id,
                        result: {
                            protocolVersion: "2025-06-18",
                            capabilities: { tools: { listChanged: true } },
                            serverInfo: { name: "wyco-mcp", version: "0.1.0" },
                        },
                    };

                case "notifications/initialized":
                    return null;

                case "tools/list": {
                    await this.ensureDaemonRunning();
                    const dynamicTools = await this.buildDirectTools();
                    return {
                        jsonrpc: "2.0",
                        id,
                        result: { tools: [...CORE_MCP_TOOLS, ...dynamicTools] },
                    };
                }

                case "tools/call": {
                    await this.ensureDaemonRunning();
                    const name = String(msg.params?.name ?? "");
                    const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
                    const payload = await this.dispatchTool(name, args);
                    return {
                        jsonrpc: "2.0",
                        id,
                        result: {
                            content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
                            structuredContent: payload,
                        },
                    };
                }

                default:
                    if (id === null) return null;
                    return {
                        jsonrpc: "2.0",
                        id,
                        error: { code: -32601, message: `Method not found: ${msg.method}` },
                    };
            }
        } catch (err) {
            if (id === null) return null;
            return {
                jsonrpc: "2.0",
                id,
                error: {
                    code: -32000,
                    message: err instanceof Error ? err.message : String(err),
                },
            };
        }
    }

    async serve(
        input: NodeJS.ReadableStream = process.stdin,
        output: NodeJS.WritableStream = process.stdout,
    ): Promise<void> {
        const rl = readline.createInterface({ input, crlfDelay: Infinity });
        await new Promise<void>((resolve) => {
            rl.on("line", (line) => {
                const trimmed = line.trim();
                if (!trimmed) return;
                void (async () => {
                    let parsed: JsonRpcRequest;
                    try {
                        parsed = JSON.parse(trimmed) as JsonRpcRequest;
                    } catch {
                        output.write(
                            `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`,
                        );
                        return;
                    }
                    const reply = await this.handleRequest(parsed);
                    if (reply) {
                        output.write(`${JSON.stringify(reply)}\n`);
                    }
                })();
            });
            rl.on("close", resolve);
        });
    }

    private async buildDirectTools(): Promise<Array<Record<string, unknown>>> {
        this.directToolMap.clear();
        try {
            const res = await this.fetchFn(`${this.daemonUrl}/catalogue`);
            if (!res.ok) return [];
            const data = (await res.json()) as { capabilities?: CapabilityDescriptor[] };
            const caps = data.capabilities ?? [];
            const direct: Array<Record<string, unknown>> = [];

            for (const cap of caps) {
                if (!isDirectlyExposableCapability(cap)) continue;
                const toolName = directToolNameForCapability(cap.id);
                this.directToolMap.set(toolName, cap.id);
                direct.push({
                    name: toolName,
                    description: `${cap.description} [wyco direct read-only tool; labels: ${cap.labels.join(", ") || "none"}]`,
                    inputSchema: cap.input_schema ?? { type: "object", properties: {} },
                    annotations: {
                        readOnlyHint: true,
                        destructiveHint: false,
                        openWorldHint: cap.labels.includes("external"),
                    },
                });
            }
            return direct;
        } catch {
            return [];
        }
    }

    private async dispatchTool(name: string, args: Record<string, unknown>): Promise<unknown> {
        // Direct auto-exposed non-sensitive read-only capability (routed through daemon DIFC gate!)
        if (name.startsWith("cap.")) {
            const capabilityId = this.directToolMap.get(name) ?? name.slice("cap.".length);
            const res = await this.fetchFn(`${this.daemonUrl}/invoke/agent`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    session_id: this.sessionId,
                    capability_id: capabilityId,
                    channel: "agent",
                    input: args,
                    purpose: `direct_tool:${capabilityId}`,
                }),
            });
            return res.json();
        }

        switch (name) {
            case "wyco.catalogue": {
                const res = await this.fetchFn(`${this.daemonUrl}/catalogue`);
                return res.json();
            }

            case "wyco.list_apps": {
                const res = await this.fetchFn(`${this.daemonUrl}/apps`);
                const body = (await res.json()) as Record<string, unknown>;
                return {
                    ...body,
                    trusted_shell_url: `${this.daemonUrl}/`,
                };
            }

            case "wyco.get_app": {
                const appId = encodeURIComponent(String(args.app_id ?? ""));
                const res = await this.fetchFn(`${this.daemonUrl}/apps/${appId}`);
                const body = (await res.json()) as Record<string, unknown>;
                return {
                    ...body,
                    trusted_shell_url: `${this.daemonUrl}/`,
                };
            }

            case "wyco.plan_app": {
                const res = await this.fetchFn(`${this.daemonUrl}/apps/plan`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(args.manifest),
                });
                const body = (await res.json()) as Record<string, unknown>;
                return {
                    ...body,
                    trusted_shell_url: `${this.daemonUrl}/`,
                };
            }

            case "wyco.submit_source": {
                const appId = encodeURIComponent(String(args.app_id ?? ""));
                const res = await this.fetchFn(`${this.daemonUrl}/apps/${appId}/source`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        watcher: args.watcher,
                        view: args.view,
                        props: args.props,
                        session_id: this.sessionId,
                    }),
                });
                const body = (await res.json()) as Record<string, unknown>;
                if (res.ok) {
                    return {
                        ...body,
                        trusted_shell_url: `${this.daemonUrl}/`,
                        next_step: `Ask the user to review and approve "${String(args.app_id)}" in the Trusted Shell at ${this.daemonUrl}/`,
                    };
                }
                return body;
            }

            case "wyco.open_app": {
                const appId = encodeURIComponent(String(args.app_id ?? ""));
                const res = await this.fetchFn(`${this.daemonUrl}/apps/${appId}/open`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        props: args.props,
                        session_id: this.sessionId,
                    }),
                });
                const body = (await res.json()) as Record<string, unknown>;
                return {
                    ...body,
                    trusted_shell_url: `${this.daemonUrl}/`,
                };
            }

            case "wyco.invoke": {
                const channel = args.channel === "view_only" ? "view_only" : "agent";
                const res = await this.fetchFn(`${this.daemonUrl}/invoke/agent`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        session_id: this.sessionId,
                        capability_id: args.capability_id,
                        tier: args.tier,
                        channel,
                        input: args.input ?? {},
                        purpose: String(args.purpose ?? ""),
                    }),
                });
                const body = (await res.json()) as Record<string, unknown>;

                // Enforce zero-byte LLM promise for `view_only` channel!
                if (channel === "view_only" && body.status === "ok") {
                    return {
                        status: "ok",
                        channel: "view_only",
                        routed_to: "/view/json",
                        trusted_shell_url: `${this.daemonUrl}/`,
                        bytes_to_agent: 0,
                        note: "Data streamed directly to the user's Trusted Shell (/view/json); 0 bytes returned to agent.",
                    };
                }
                return body;
            }

            case "wyco.exposure_status": {
                const res = await this.fetchFn(
                    `${this.daemonUrl}/exposure/${encodeURIComponent(this.sessionId)}`,
                );
                return res.json();
            }

            default:
                throw new Error(`Unknown wyco MCP tool "${name}"`);
        }
    }
}

const isEntrypoint =
    process.argv[1] !== undefined &&
    import.meta.url === new URL(`file://${process.argv[1]}`).href;

if (isEntrypoint) {
    const daemonUrl = process.env.WYCO_DAEMON_URL ?? "http://127.0.0.1:3000";
    const frontend = new WycoMcpFrontend({
        daemonUrl,
        autoStartDaemon: process.env.WYCO_NO_AUTOSTART !== "1",
    });
    await frontend.serve();
}
