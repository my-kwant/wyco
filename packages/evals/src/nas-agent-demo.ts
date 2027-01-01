import { viewGuide } from "@wyco/core/view";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    chatCompletion,
    extractCodeBlock,
    resolveModel,
    type ChatMessage,
} from "./client.js";

const DAEMON_URL = (process.env.WYCO_DAEMON_URL ?? "http://127.0.0.1:3000").replace(/\/$/, "");
/** Same agent credential the MCP server uses; it cannot approve or read runtime data. */
const AGENT_TOKEN =
    process.env.WYCO_AGENT_TOKEN ??
    fs
        .readFileSync(
            path.join(process.env.WYCO_STATE_DIR ?? path.join(os.homedir(), ".wyco"), "agent-token"),
            "utf8",
        )
        .trim();
const AUTH = { Authorization: `Bearer ${AGENT_TOKEN}` };
const LLM_BASE_URL = (process.env.WYCO_EVAL_BASE_URL ?? "http://127.0.0.1:8080/v1").replace(
    /\/$/,
    "",
);
const PROGRAM_ID = "nas-alerts";
const VIEW_ID = "nas-dashboard";
const MAX_ATTEMPTS = Number(process.env.WYCO_DEMO_MAX_ATTEMPTS ?? 3);
const TEMPERATURE = Number(process.env.WYCO_EVAL_TEMPERATURE ?? 1.0);
const MAX_TOKENS = Number(process.env.WYCO_EVAL_MAX_TOKENS ?? 16384);

async function main() {
    const model = await resolveModel(LLM_BASE_URL, process.env.WYCO_EVAL_MODEL);
    console.log(`[wyco-qwen-demo] Model: ${model} (${LLM_BASE_URL})`);
    console.log(`[wyco-qwen-demo] Daemon: ${DAEMON_URL}`);

    // 1. Discover capability schemas ONLY (0 bytes of user data!)
    const catRes = await fetch(`${DAEMON_URL}/catalogue`, { headers: AUTH });
    if (!catRes.ok) {
        throw new Error(`Cannot reach daemon /catalogue at ${DAEMON_URL}: ${catRes.status}`);
    }
    const catalogue = (await catRes.json()) as {
        capabilities: Array<Record<string, unknown>>;
    };
    if (catalogue.capabilities.length === 0) {
        throw new Error(
            "Daemon has 0 registered capabilities. After pnpm build, start it with: WYCO_CONFIG=apps/daemon/test/mock-nas/wyco.yaml pnpm --filter @wyco/daemon start",
        );
    }
    console.log(
        `[wyco-qwen-demo] Discovered ${catalogue.capabilities.length} capability schemas (0 bytes of user data read).`,
    );

    // 2. Ask Qwen to plan both units and submit to POST /units/plan (with automated feedback loop)
    const planMessages: ChatMessage[] = [
        {
            role: "system",
            content: [
                "You plan wyco units: small programs that run on the user's computer.",
                "Output ONLY a single JSON object inside a ```json code block.",
                "Rules:",
                `- The object is { "units": { "${PROGRAM_ID}": <manifest>, "${VIEW_ID}": <manifest> } }.`,
                "- A manifest has the keys: purpose, runs ('screen' for a view, 'background' for a program), uses, and optionally output. No extra keys.",
                "- uses is an object of all that the unit may use, by ID. Each value has keys: tier, optional confirm ('none'|'per_invocation'|'typed_confirm'), optional max_calls_per_minute, optional input_constraints.",
                "- Choose the MOST RESTRICTIVE tier sufficient (use 'metadata_only' for nas.shares.list).",
                "- Set confirm: 'per_invocation' on destructive capabilities (nas.service.restart).",
                `- The program uses only nas.shares.list, nas.metrics.watch and core.notify. Its output is { shape: 'stream', schema: <strict JSON Schema object with additionalProperties: false> }.`,
                `- The view also uses "${PROGRAM_ID}", with tier 'full'.`,
            ].join("\n"),
        },
        {
            role: "user",
            content: [
                "Governed capability schemas from daemon GET /catalogue:",
                "```json",
                JSON.stringify(catalogue.capabilities, null, 2),
                "```",
                "",
                "User request: \"Build me a NAS dashboard to monitor share capacity, live CPU/temp sensors, browse a local file, adjust fan target temp safely, restart SMB service with confirmation, and alert me from the background if any share >= 90% or temp > 75°C (sending `{ kind: 'temp' | 'capacity', message: string }` so the dashboard displays the alerts live).\"",
            ].join("\n"),
        },
    ];

    /** What to write each unit against, by its ID. */
    interface PlanResponse {
        units: Record<string, { declarations: string }>;
    }

    let planResult: PlanResponse | null = null;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        console.log(`[wyco-qwen-demo] Planning the units (attempt ${attempt}/${MAX_ATTEMPTS})...`);
        const res = await chatCompletion({
            baseUrl: LLM_BASE_URL,
            model,
            messages: planMessages,
            temperature: TEMPERATURE,
            maxTokens: MAX_TOKENS,
        });
        const jsonText = extractCodeBlock(res.content, ["json"]);
        const postRes = await fetch(`${DAEMON_URL}/units/plan`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...AUTH },
            body: jsonText,
        });
        const body = (await postRes.json()) as PlanResponse;
        if (postRes.ok && body.units[PROGRAM_ID] && body.units[VIEW_ID]) {
            planResult = body;
            console.log(
                `[wyco-qwen-demo] ✔ Plan accepted (${res.latencyMs}ms, ${res.tokensPerSec ?? "?"} tok/s)`,
            );
            break;
        }
        console.log(`[wyco-qwen-demo] ✖ Plan rejected by daemon:`, body);
        planMessages.push({ role: "assistant", content: res.content });
        planMessages.push({
            role: "user",
            content: `Daemon rejected your plan, or it does not have both units:\n${JSON.stringify(body, null, 2)}\nFix all errors and output ONLY the corrected JSON inside a \`\`\`json code block.`,
        });
    }

    if (!planResult) {
        throw new Error("Failed to obtain a valid plan from Qwen");
    }

    // 3. Author both against daemon-generated declarations. The program first, because the view uses it
    const compiler = { model, fenced: ["ts", "typescript"] };
    await author({
        ...compiler,
        unitId: PROGRAM_ID,
        system: [
            "You are authoring a wyco unit that runs in the background, using standard TypeScript and RxJS 7.",
            "Output ONLY valid TypeScript code inside a ```ts code block.",
            "Rules:",
            "- Only import from 'rxjs', '@wyco/nas', and '@wyco/core'.",
            "- Default-export a function without parameters that returns an RxJS `Observable<Output>` (do NOT call .subscribe() yourself).",
            "- Call `notify({ level: 'alert', message: ... })` via `tap(...)` when alerts fire.",
        ],
        declarations: planResult.units[PROGRAM_ID].declarations,
        task: "Watch `metricsWatch({ intervalMs: 2500 })` for `tempC > 75` (throttled 15s) and poll `sharesList({})` via `timer(0, 60000)` + `switchMap` for any share with `usedPct >= 90`. Merge both alert streams, call `notify({ level: 'alert', message: ... })` via `tap`, and return the merged Observable from the default export.",
    });
    await author({
        ...compiler,
        fenced: ["tsx", ...compiler.fenced],
        unitId: VIEW_ID,
        system: [
            "You are authoring a wyco view: a sandboxed React 19 component, using standard React and RxJS 7.",
            "Output ONLY valid TSX code inside a ```tsx code block.",
            "Rules:",
            "- Do NOT use explicit `: JSX.Element` return type annotations (React 19; let TypeScript infer the return type).",
            "- `fanSetTargetTemp` and `serviceRestart` return Promises — await them in button handlers.",
            "- Respect all JSDoc @minimum/@maximum/@default constraints in the `.d.ts`.",
            "- Clean up every RxJS subscription with `.unsubscribe()` in `useEffect`.",
            ...viewGuide().map((rule) => `- ${rule}`),
            "- Keep it under ~120 lines.",
        ],
        declarations: planResult.units[VIEW_ID].declarations,
        task: "Build a compact NAS Dashboard React component (`export default function NasDashboard()`) that displays live CPU%/temp from `metricsWatch({ intervalMs: 2000 })`, share capacity from `sharesList({})`, live alerts from `nasAlerts()` (`@wyco/units`), a fan target temp control respecting the JSDoc min/max/default bounds (`fanSetTargetTemp`), a button to read `/mnt/pool0/backups/status.log` via `filesRead`, and a button to restart `'smb'` via `serviceRestart({ name: 'smb' })`.",
    });

    console.log(`\n🎉 Qwen planned, authored, and compiled "${PROGRAM_ID}" and "${VIEW_ID}" with 0 bytes of user data!`);
    console.log(`👉 Open the Trusted Shell at ${DAEMON_URL}/ (not signed in? run: pnpm shell:pair) to review and approve both, and open Qwen's sandboxed NAS dashboard!`);
}

interface Authoring {
    model: string;
    unitId: string;
    system: string[];
    declarations: string;
    task: string;
    /** The languages of the code block to look for. */
    fenced: string[];
}

/** Has the model write one unit, with the daemon's errors as feedback. */
async function author({ model, unitId, system, declarations, task, fenced }: Authoring): Promise<void> {
    const messages: ChatMessage[] = [
        { role: "system", content: system.join("\n") },
        {
            role: "user",
            content: ["Daemon-generated declarations:", "```ts", declarations, "```", "", `Task: ${task}`].join("\n"),
        },
    ];

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        console.log(`[wyco-qwen-demo] Authoring ${unitId} (attempt ${attempt}/${MAX_ATTEMPTS})...`);
        const res = await chatCompletion({
            baseUrl: LLM_BASE_URL,
            model,
            messages,
            temperature: TEMPERATURE,
            maxTokens: MAX_TOKENS,
        });
        const source = extractCodeBlock(res.content, fenced);
        const post = (route: string, body: object) =>
            fetch(`${DAEMON_URL}${route}`, {
                method: "POST",
                headers: { "Content-Type": "application/json", ...AUTH },
                body: JSON.stringify(body),
            });
        let answer = await post(`/units/${unitId}/try`, { source });
        if (answer.ok) {
            answer = await post("/units/submit", { unit_ids: [unitId] });
        }
        const body = await answer.json();
        if (answer.ok) {
            console.log(
                `[wyco-qwen-demo] ✔ ${unitId} typechecked & bundled (${res.latencyMs}ms, ${res.tokensPerSec ?? "?"} tok/s)`,
            );
            return;
        }
        console.log(`[wyco-qwen-demo] ✖ ${unitId} compiler errors:`, body);
        messages.push(
            { role: "assistant", content: res.content },
            {
                role: "user",
                content: `Daemon compiler errors:\n${JSON.stringify(body, null, 2)}\nFix all errors and return ONLY the corrected code inside one code block.`,
            },
        );
    }
    throw new Error(`Failed to compile Qwen's ${unitId}`);
}

main().catch((err) => {
    console.error("[wyco-qwen-demo] Failed:", err);
    process.exit(1);
});
