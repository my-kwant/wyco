import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { lineReader, parseMessage, type CapabilityDescriptor } from "@wyco/core";
import { readArguments } from "./arguments.js";
import {
    guideFor,
    guideForAll,
    instructionsFor,
    PLAN_UNITS_DESCRIPTION,
    SUBMIT_UNITS_DESCRIPTION,
    TRY_UNIT_DESCRIPTION,
    type DeclaredUnit,
} from "./guidance.js";

export { guideFor } from "./guidance.js";

interface JsonRpcRequest {
    jsonrpc: "2.0";
    id?: string | number | null;
    method: string;
    params?: Record<string, unknown>;
}

export interface WycoMcpFrontendOptions {
    daemonUrl: string;
    /** Self-reported label shown in the audit log. It has no effect on what is allowed. */
    sessionId?: string;
    /** Defaults to `WYCO_AGENT_TOKEN`, then `<state dir>/agent-token`. */
    agentToken?: string;
    fetchImpl?: typeof fetch;
    autoStartDaemon?: boolean;
}

const COLLECT_WAIT_MS = 20_000;

/**
 * What an agent sends to try one unit. The code is a field of the tool itself: inside another object it
 * would have to be escaped, and small models lose track of that in every third call.
 */
const ATTEMPT_PROPERTIES = {
    unit_id: { type: "string" },
    source: {
        type: "string",
        description: "All of the code: vanilla React TSX for a view, or vanilla RxJS TypeScript",
    },
    edits: {
        type: "string",
        description: [
            "In place of source, to change code that the unit has. One or more blocks, each with whole lines that are in the code exactly once:",
            "<<<<<<< SEARCH",
            "lines as they are now",
            "=======",
            "lines to put there",
            ">>>>>>> REPLACE",
        ].join("\n"),
    },
    input: {
        type: "object",
        description:
            "Optional, for a view: what to open it with, matching its input. The user's view opens with the last one that you sent",
    },
    sample_data: {
        type: "object",
        description:
            "Optional made-up values to open a view with, by the ID of what the view uses: one result, or a list of values for a stream. Those arrive within moments of each other, so a chart over time needs a time for each value that doesn't come from the clock, or a `timeline`. Without it, values are made up from the schemas.",
    },
    clicks: {
        type: "array",
        items: { type: "string" },
        maxItems: 10,
        description: "For a view: labels of what to click on, one after the other, such as [\"Start\", \"Stop\"]",
    },
    without: {
        type: "array",
        items: { type: "string" },
        description: "For a view: IDs of optional parts, to open it as if the user had turned these off",
    },
    screenshot: {
        type: "boolean",
        description:
            "For a view: adds a picture of it after the last click, or one for each moment in `watch`. Only if you can see images.",
    },
    watch: {
        type: "array",
        items: { type: "number" },
        maxItems: 6,
        description:
            "For a view that changes over time: at which seconds to look at it, such as [1, 10, 45]. Up to 600, and you don't wait for them",
    },
    timeline: {
        type: "object",
        description:
            "With `watch`: when a stream sends what, by its ID, in place of its sample_data. Such as { \"host.gpu\": [{ \"at\": 0, \"every\": 1, \"value\": … }, { \"at\": 10, \"value\": … }] }, in seconds. `every` sends the value again until the next one.",
    },
};

const CORE_MCP_TOOLS = [
    {
        name: "wyco.catalogue",
        description:
            "List all wyco-governed capability schemas (including those with private data, and actions) plus boundary attestation. Returns schemas ONLY (0 bytes of user data).",
        inputSchema: { type: "object", properties: {} },
    },
    {
        name: "wyco.list_units",
        description:
            "Recall all approved/planned wyco units (id, purpose, runs, lifecycle, uses, input, output, `draft` if it has changes that were not submitted, and `turned_off` or `unwanted` for what the user doesn't want it to use) so you can reuse, open, or extend existing local software across sessions. Returns metadata only (0 bytes of private runtime data).",
        inputSchema: { type: "object", properties: {} },
    },
    {
        name: "wyco.get_unit",
        description:
            "Recall a unit's manifest, source code, generated type declarations, the `guide` for writing it, and the input that a view was opened with, so you can iterate on or repair it. With `draft`, this is work that was not submitted yet, and `submitted_source` is the code before it. Never returns what it sent, nor its error log.",
        inputSchema: {
            type: "object",
            properties: {
                unit_id: { type: "string", description: "Unit ID from wyco.list_units" },
            },
            required: ["unit_id"],
        },
    },
    {
        name: "wyco.plan_units",
        description: PLAN_UNITS_DESCRIPTION,
        inputSchema: {
            type: "object",
            properties: {
                units: {
                    type: "object",
                    description: "The complete manifest of each unit, by unit ID",
                    additionalProperties: { type: "object" },
                },
            },
            required: ["units"],
        },
    },
    {
        name: "wyco.try_unit",
        description: TRY_UNIT_DESCRIPTION,
        inputSchema: { type: "object", properties: ATTEMPT_PROPERTIES, required: ["unit_id"] },
    },
    {
        name: "wyco.submit_units",
        description: SUBMIT_UNITS_DESCRIPTION,
        inputSchema: {
            type: "object",
            properties: {
                unit_ids: {
                    type: "array",
                    items: { type: "string" },
                    description: "All units to hand over together, such as [\"hot-shares\", \"home-dashboard\"]",
                },
            },
            required: ["unit_ids"],
        },
    },
    {
        name: "wyco.open_unit",
        description:
            "Open and focus an already-approved view in the user's Trusted Shell, optionally with an updated input that matches its manifest. A new view opens by itself when the user approves it. If the shell isn't open anywhere, nothing appears, and the user has to open it first.",
        inputSchema: {
            type: "object",
            properties: {
                unit_id: { type: "string", description: "ID of an approved unit that runs on the screen" },
                input: { type: "object", description: "Optional updated input for the view" },
            },
            required: ["unit_id"],
        },
    },
    {
        name: "wyco.switch_unit",
        description:
            "Switch an approved background unit on, so that it goes on without a view, or off. One that changes a device such as the light gets it at once, so don't switch off another one first. If one that is on waits for the device, switch it on again. Switching one on asks the user first, unless you could do all that it does without asking yourself, and switching one off asks too: status 'awaiting_approval' comes with a request_id for wyco.collect, which answers 'released' once it is switched. The user sets on the page \"Agents\" of the shell what needs no question. A unit that takes an input or gives a single answer has no switch: call it with wyco.invoke.",
        inputSchema: {
            type: "object",
            properties: {
                unit_id: { type: "string", description: "ID of an approved unit that runs in the background" },
                on: { type: "boolean" },
                purpose: { type: "string" },
            },
            required: ["unit_id", "on", "purpose"],
        },
    },
    {
        name: "wyco.invoke",
        description:
            "Invoke a governed capability, or an approved background unit that has an output, directly with explicit disclosure tier and purpose. Sensitive results, external calls and actions whose `asks_when` isn't `never` return status 'awaiting_approval' and a request_id, unless the user lets agents go ahead: they decide in the Trusted Shell, then you fetch the outcome with wyco.collect. ACCESS_DENIED means that the user doesn't want agents to do this, so don't look for another way. Use channel='view_only' to send a read-only result straight to the user's /view/json inspector (0 bytes returned to agent). For an answer from `sensitive` data, build a view that shows it instead: the user gets it without having to let you see the data.",
        inputSchema: {
            type: "object",
            properties: {
                capability_id: { type: "string", description: "From wyco.catalogue, or the ID of a unit" },
                tier: {
                    type: "string",
                    description:
                        "The narrowest one with the fields you need. May be left out if the capability has only one.",
                },
                channel: { type: "string", enum: ["agent", "view_only"], default: "agent" },
                input: { type: "object", default: {} },
                purpose: { type: "string" },
            },
            required: ["capability_id", "purpose"],
        },
    },
    {
        name: "wyco.collect",
        description:
            "Fetch the outcome of an 'awaiting_approval' request by request_id. Waits up to 20 seconds for the user. Returns 'pending', 'released' (with the result, available once), 'declined', 'failed' or 'expired'. If still pending, tell the user a decision is waiting in the Trusted Shell instead of polling repeatedly.",
        inputSchema: {
            type: "object",
            properties: { request_id: { type: "string" } },
            required: ["request_id"],
        },
    },
];

export function isDirectlyExposableCapability(cap: CapabilityDescriptor): boolean {
    return (
        cap.shape !== "action" &&
        // What wyco offers itself is for the code of units
        cap.server_id !== "core" &&
        !cap.labels.includes("sensitive") &&
        !cap.labels.includes("external") &&
        // The tool takes the capability's own input, which has no place to name a tier
        cap.tier_order.length === 1
    );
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

type ByUnit = Record<string, Record<string, unknown>>;

const ASK_THEN_COLLECT =
    "Ask the user to decide in the Trusted Shell, then call wyco.collect with this request_id.";

/** What an agent hears about one unit that it tried. */
interface TryAnswer extends Record<string, unknown> {
    ok?: boolean;
    drafts?: string[];
    without_code?: string[];
    view?: { screenshot?: string; pictures?: string[] };
}

/** What to do after a try. Undefined if the agent only looked at what the user has already. */
function nextStepAfterTry({ ok, drafts, without_code: withoutCode = [] }: TryAnswer): string | undefined {
    if (ok === false) {
        return "Fix this, and try it again. wyco kept what you sent, so send only `edits`, or what was missing.";
    }
    if (!drafts) {
        return undefined;
    }
    if (withoutCode.length > 0) {
        return `The user can't see this yet. Next, send the code of ${withoutCode.join(", ")} with wyco.try_unit.`;
    }
    return `The user can't see this yet. Once it does all that they asked for, call wyco.submit_units with ${JSON.stringify({ unit_ids: drafts })}.`;
}

/** What to do after submitting, by what became of the updates. */
function nextStepFor(units: ByUnit, daemonUrl: string): string {
    const waiting = Object.keys(units).filter((id) => units[id].update !== "active");
    return waiting.length > 0
        ? `Ask the user to review and approve ${waiting.join(", ")} in the Trusted Shell at ${daemonUrl}/`
        : "The units are updated. The user has already allowed all that they use, so there is nothing to approve. Where the user has one open, it updates there too.";
}

/**
 * Stdio JSON-RPC 2.0 MCP front-end for external agent harnesses (Claude Code, Cursor,
 * Claude Desktop, Antigravity, etc.).
 * - Auto-starts the local wyco daemon if unreachable (when enabled).
 * - Exposes core planning/recall/consent tools plus auto-exposed read-only capabilities that are
 *   neither sensitive nor external directly in `tools/list` (still routed through the daemon gate).
 * - Enforces zero-byte return on `channel: "view_only"`.
 */
export class WycoMcpFrontend {
    private readonly daemonUrl: string;
    private readonly fetchFn: typeof fetch;
    private readonly autoStartDaemon: boolean;
    private readonly sessionId: string;
    private readonly configuredToken?: string;
    private readonly directToolMap = new Map<string, string>();
    private daemonReadyChecked = false;

    constructor(opts: WycoMcpFrontendOptions) {
        this.daemonUrl = opts.daemonUrl.replace(/\/$/, "");
        this.fetchFn = opts.fetchImpl ?? fetch;
        this.autoStartDaemon = opts.autoStartDaemon ?? false;
        this.configuredToken = opts.agentToken ?? process.env.WYCO_AGENT_TOKEN;
        this.sessionId = opts.sessionId ?? process.env.WYCO_SESSION_ID ?? "sess_mcp_default";
    }

    async ensureDaemonRunning(): Promise<void> {
        if (!this.autoStartDaemon || this.daemonReadyChecked) {
            return;
        }
        this.daemonReadyChecked = true;

        try {
            const res = await this.fetchFn(`${this.daemonUrl}/health`, {
                signal: AbortSignal.timeout(1000),
            });
            if (res.ok) {
                return;
            }
        } catch {
            // Daemon not running yet; attempt local background launch
        }

        const daemonEntry = resolveLocalDaemonEntry();
        if (!daemonEntry) {
            return;
        }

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
                if (res.ok) {
                    return;
                }
            } catch {
                // still booting
            }
        }
    }

    async handleRequest(msg: JsonRpcRequest): Promise<Record<string, unknown> | null> {
        const id = msg.id ?? null;

        try {
            switch (msg.method) {
                case "initialize": {
                    await this.ensureDaemonRunning();
                    const sources = new Set((await this.catalogue()).map((cap) => cap.server_id));
                    return {
                        jsonrpc: "2.0",
                        id,
                        result: {
                            protocolVersion: "2025-06-18",
                            capabilities: { tools: { listChanged: true } },
                            serverInfo: { name: "wyco-mcp", version: "0.1.0" },
                            instructions: instructionsFor([...sources].sort()),
                        },
                    };
                }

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
                    const schema = CORE_MCP_TOOLS.find((tool) => tool.name === name)?.inputSchema ?? {};
                    const args = readArguments((msg.params?.arguments ?? {}) as Record<string, unknown>, schema);
                    // Models see a picture only as an image, and would read it as text otherwise
                    const { pictures = [], ...payload } = await this.dispatchTool(name, args);
                    const images = (pictures as string[]).map((data) => ({ type: "image", data, mimeType: "image/png" }));
                    return {
                        jsonrpc: "2.0",
                        id,
                        result: {
                            content: [{ type: "text", text: JSON.stringify(payload) }, ...images],
                            structuredContent: payload,
                        },
                    };
                }

                default:
                    if (id === null) {
                        return null;
                    }
                    return {
                        jsonrpc: "2.0",
                        id,
                        error: { code: -32601, message: `Method not found: ${msg.method}` },
                    };
            }
        } catch (err) {
            if (id === null) {
                return null;
            }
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
        const answer = async (line: string) => {
            const message = parseMessage(line) as JsonRpcRequest | null;
            const reply = message
                ? await this.handleRequest(message)
                : { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } };
            if (reply) {
                output.write(`${JSON.stringify(reply)}\n`);
            }
        };
        await new Promise<void>((resolve) => {
            input.on("data", lineReader((line) => void answer(line)));
            input.on("end", resolve);
        });
    }

    /** Read per call: the daemon creates the token file on its first start. */
    private agentToken(): string | null {
        if (this.configuredToken) {
            return this.configuredToken;
        }
        const stateDir = process.env.WYCO_STATE_DIR ?? path.join(os.homedir(), ".wyco");
        try {
            return fs.readFileSync(path.join(stateDir, "agent-token"), "utf8").trim();
        } catch {
            return null;
        }
    }

    private request(route: string, body?: unknown): Promise<Response> {
        const token = this.agentToken();
        return this.fetchFn(`${this.daemonUrl}${route}`, {
            ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
            headers: {
                ...(body === undefined ? {} : { "Content-Type": "application/json" }),
                ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
        });
    }

    /** Empty when the daemon cannot be reached: agents can still connect, and see wyco's own tools. */
    private async catalogue(): Promise<CapabilityDescriptor[]> {
        try {
            const res = await this.request("/catalogue");
            if (!res.ok) {
                return [];
            }
            const data = (await res.json()) as { capabilities?: CapabilityDescriptor[] };
            return data.capabilities ?? [];
        } catch {
            return [];
        }
    }

    private async buildDirectTools(): Promise<Array<Record<string, unknown>>> {
        const caps = await this.catalogue();
        const direct: Array<Record<string, unknown>> = [];

        this.directToolMap.clear();
        for (const cap of caps) {
            if (!isDirectlyExposableCapability(cap)) {
                continue;
            }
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
    }

    private async dispatchTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
        const shellUrl = { trusted_shell_url: `${this.daemonUrl}/` };
        const json = async (res: Response) => (await res.json()) as Record<string, unknown>;
        const withNextStep = (body: Record<string, unknown>) =>
            body.status === "awaiting_approval" ? { ...body, ...shellUrl, next_step: ASK_THEN_COLLECT } : body;
        const unitRoute = (suffix = "") =>
            `/units/${encodeURIComponent(String(args.unit_id ?? ""))}${suffix}`;

        if (name.startsWith("cap.")) {
            if (!this.directToolMap.has(name)) {
                await this.buildDirectTools();
            }
            const capabilityId = this.directToolMap.get(name);
            if (!capabilityId) {
                throw new Error(`Unknown wyco MCP tool "${name}"`);
            }
            return json(
                await this.request("/invoke/agent", {
                    session_id: this.sessionId,
                    capability_id: capabilityId,
                    channel: "agent",
                    input: args,
                    purpose: `direct_tool:${capabilityId}`,
                }),
            );
        }

        switch (name) {
            case "wyco.catalogue":
                return json(await this.request("/catalogue"));

            case "wyco.list_units":
                return { ...(await json(await this.request("/units"))), ...shellUrl };

            case "wyco.get_unit": {
                const unit = await json(await this.request(unitRoute()));
                // An error has none
                const guide = unit.manifest ? { guide: guideFor(unit as unknown as DeclaredUnit) } : {};
                return { ...unit, ...guide, ...shellUrl };
            }

            case "wyco.plan_units": {
                const body = await json(await this.request("/units/plan", { units: args.units ?? null }));
                const guide = body.units ? { guide: guideForAll(body.units as Record<string, DeclaredUnit>) } : {};
                return { ...body, ...guide, ...shellUrl };
            }

            case "wyco.try_unit": {
                const { unit_id: _, ...attempt } = args;
                const answer = (await json(await this.request(unitRoute("/try"), attempt))) as TryAnswer;
                const { screenshot, pictures = [], ...view } = answer.view ?? {};
                const nextStep = nextStepAfterTry(answer);
                return {
                    ...answer,
                    ...(answer.view ? { view } : {}),
                    ...(nextStep ? { next_step: nextStep } : {}),
                    pictures: screenshot ? [screenshot, ...pictures] : pictures,
                };
            }

            case "wyco.submit_units": {
                const body = { unit_ids: args.unit_ids, session_id: this.sessionId };
                const res = await this.request("/units/submit", body);
                const answer = await json(res);
                if (!res.ok) {
                    return answer;
                }
                const nextStep = nextStepFor(answer.units as ByUnit, this.daemonUrl);
                return { ...answer, ...shellUrl, next_step: nextStep };
            }

            case "wyco.open_unit":
                return {
                    ...(await json(
                        await this.request(unitRoute("/open"), {
                            input: args.input,
                            session_id: this.sessionId,
                        }),
                    )),
                    ...shellUrl,
                };

            case "wyco.invoke": {
                const channel = args.channel === "view_only" ? "view_only" : "agent";
                const body = await json(
                    await this.request("/invoke/agent", {
                        session_id: this.sessionId,
                        capability_id: args.capability_id,
                        tier: args.tier,
                        channel,
                        input: args.input ?? {},
                        purpose: String(args.purpose ?? ""),
                    }),
                );

                // The daemon already withholds `view_only` values; never forward one regardless
                if (channel === "view_only" && body.status === "ok") {
                    return {
                        status: "ok",
                        channel: "view_only",
                        routed_to: "/view/json",
                        ...shellUrl,
                        bytes_to_agent: 0,
                        note: "Data streamed directly to the user's Trusted Shell (/view/json); 0 bytes returned to agent.",
                    };
                }
                return withNextStep(body);
            }

            case "wyco.switch_unit": {
                const { on, purpose } = args;
                const body = { session_id: this.sessionId, on, purpose };
                return withNextStep(await json(await this.request(unitRoute("/switch"), body)));
            }

            case "wyco.collect": {
                const route = `/requests/${encodeURIComponent(String(args.request_id ?? ""))}/collect`;
                const deadline = Date.now() + COLLECT_WAIT_MS;
                while (true) {
                    const body = await json(await this.request(route, {}));
                    if (body.status !== "pending" || Date.now() >= deadline) {
                        return body;
                    }
                    await new Promise((r) => setTimeout(r, 1000));
                }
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
