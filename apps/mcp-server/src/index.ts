import readline from "node:readline";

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
}

const MCP_TOOLS = [
    {
        name: "wyco.catalogue",
        description:
            "List all wyco-governed capability schemas and boundary attestation. Returns schemas ONLY (0 bytes of user data).",
        inputSchema: { type: "object", properties: {} },
    },
    {
        name: "wyco.plan_app",
        description:
            "Submit a wyco.json Application manifest. Validates capabilities/tiers and returns generated per-component @wyco/* .d.ts declarations.",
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
        description:
            "Submit watcher.ts and/or view.tsx source code for a planned application. Typechecks against generated .d.ts and bundles for Trusted Shell approval.",
        inputSchema: {
            type: "object",
            properties: {
                app_id: { type: "string" },
                watcher: { type: "string", description: "Vanilla RxJS watcher.ts source code" },
                view: { type: "string", description: "Vanilla React view.tsx source code" },
            },
            required: ["app_id"],
        },
    },
    {
        name: "wyco.invoke",
        description:
            "Invoke a governed capability directly. Use channel='view_only' to stream sensitive data straight to the user's Trusted Shell /view/json inspector (0 bytes returned to agent; no agent taint).",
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

/**
 * Stdio JSON-RPC 2.0 MCP front-end for external agent harnesses (Claude Code, Cursor, etc.).
 * Keeps a persistent daemon-backed `session_id` and enforces the honest-boundary / `view_only`
 * zero-byte promise before returning results to the LLM.
 */
export class WycoMcpFrontend {
    private readonly daemonUrl: string;
    private readonly fetchFn: typeof fetch;
    private sessionId: string;

    constructor(opts: WycoMcpFrontendOptions) {
        this.daemonUrl = opts.daemonUrl.replace(/\/$/, "");
        this.fetchFn = opts.fetchImpl ?? fetch;
        this.sessionId = opts.sessionId ?? process.env.WYCO_SESSION_ID ?? "sess_mcp_default";
    }

    async handleRequest(msg: JsonRpcRequest): Promise<Record<string, unknown> | null> {
        const id = msg.id ?? null;

        try {
            switch (msg.method) {
                case "initialize":
                    return {
                        jsonrpc: "2.0",
                        id,
                        result: {
                            protocolVersion: "2025-06-18",
                            capabilities: { tools: { listChanged: false } },
                            serverInfo: { name: "wyco-mcp", version: "0.1.0" },
                        },
                    };

                case "notifications/initialized":
                    return null;

                case "tools/list":
                    return {
                        jsonrpc: "2.0",
                        id,
                        result: { tools: MCP_TOOLS },
                    };

                case "tools/call": {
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

    private async dispatchTool(name: string, args: Record<string, unknown>): Promise<unknown> {
        switch (name) {
            case "wyco.catalogue": {
                const res = await this.fetchFn(`${this.daemonUrl}/catalogue`);
                return res.json();
            }

            case "wyco.plan_app": {
                const res = await this.fetchFn(`${this.daemonUrl}/apps/plan`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(args.manifest),
                });
                return res.json();
            }

            case "wyco.submit_source": {
                const appId = encodeURIComponent(String(args.app_id ?? ""));
                const res = await this.fetchFn(`${this.daemonUrl}/apps/${appId}/source`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        watcher: args.watcher,
                        view: args.view,
                    }),
                });
                return res.json();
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
    const frontend = new WycoMcpFrontend({ daemonUrl });
    await frontend.serve();
}
