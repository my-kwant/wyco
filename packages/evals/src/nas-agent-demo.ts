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
            "Daemon has 0 registered capabilities. Start it with: pnpm demo",
        );
    }
    console.log(
        `[wyco-qwen-demo] Discovered ${catalogue.capabilities.length} capability schemas (0 bytes of user data read).`,
    );

    // 2. Ask Qwen to plan wyco.json and submit to POST /apps/plan (with automated feedback loop)
    const planMessages: ChatMessage[] = [
        {
            role: "system",
            content: [
                "You are authoring a wyco Application manifest (`wyco.json`).",
                "Output ONLY a single JSON object inside a ```json code block.",
                "Rules:",
                "- Top-level keys (strict, no extra keys): id, name, version, purpose, capabilities, components.",
                "- Each capabilities[] entry has keys: id, tier, optional confirm ('none'|'per_invocation'|'typed_confirm'), optional max_calls_per_minute, optional input_constraints. Do NOT include 'channel'.",
                "- Choose the MOST RESTRICTIVE tier sufficient (use 'metadata_only' for nas.shares.list).",
                "- Set confirm: 'per_invocation' on destructive capabilities (nas.service.restart).",
                "- components.view has keys: entry ('view.tsx'), runtime ('browser_iframe'), allowed_capabilities (string[]), allowed_streams (must be ['watcher'] if consuming watcher stream).",
                "- components.watcher has keys: entry ('watcher.ts'), runtime ('deno_worker'), allowed_capabilities (string[] — least privilege: only nas.shares.list and nas.metrics.watch), output_schema (strict JSON Schema object with additionalProperties: false).",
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
                "User request: \"Build me a Home NAS Dashboard & Disk Watcher (`id: 'app_qwen_nas_v1'`) to monitor share capacity, live CPU/temp sensors, browse a local file, adjust fan target temp safely, restart SMB service with confirmation, and alert via a background watcher if any share >= 90% or temp > 75°C (emitting `{ kind: 'temp' | 'capacity', message: string }` so the view displays live watcher alerts).\"",
            ].join("\n"),
        },
    ];

    interface PlanResponse {
        manifest: { id: string; components: { watcher?: { output_schema: unknown } } };
        environments: {
            view?: { dts: string };
            watcher?: { dts: string; outputHarness?: string };
        };
    }

    let planResult: PlanResponse | null = null;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        console.log(`[wyco-qwen-demo] Planning wyco.json (attempt ${attempt}/${MAX_ATTEMPTS})...`);
        const res = await chatCompletion({
            baseUrl: LLM_BASE_URL,
            model,
            messages: planMessages,
            temperature: TEMPERATURE,
            maxTokens: MAX_TOKENS,
        });
        const jsonText = extractCodeBlock(res.content, ["json"]);
        const postRes = await fetch(`${DAEMON_URL}/apps/plan`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...AUTH },
            body: jsonText,
        });
        const body = await postRes.json();
        if (postRes.ok) {
            planResult = body as PlanResponse;
            console.log(
                `[wyco-qwen-demo] ✔ Plan accepted (${res.latencyMs}ms, ${res.tokensPerSec ?? "?"} tok/s): id=${planResult.manifest.id}`,
            );
            break;
        }
        console.log(`[wyco-qwen-demo] ✖ Plan rejected by daemon:`, body);
        planMessages.push({ role: "assistant", content: res.content });
        planMessages.push({
            role: "user",
            content: `Daemon rejected your wyco.json plan:\n${JSON.stringify(body, null, 2)}\nFix all errors and output ONLY the corrected JSON inside a \`\`\`json code block.`,
        });
    }

    if (!planResult) {
        throw new Error("Failed to obtain a valid plan from Qwen");
    }

    const appId = planResult.manifest.id;
    const watcherDts = planResult.environments.watcher?.dts ?? "";
    const viewDts = planResult.environments.view?.dts ?? "";
    const watcherOutputSchema = planResult.manifest.components.watcher?.output_schema;

    // 3. Author watcher.ts against daemon-generated .d.ts (with tsc feedback loop)
    const watcherMessages: ChatMessage[] = [
        {
            role: "system",
            content: [
                "You are authoring `watcher.ts` for a wyco Deno worker using standard TypeScript and RxJS 7.",
                "Output ONLY valid TypeScript code inside a ```ts code block.",
                "Rules:",
                "- Only import from 'rxjs', '@wyco/nas', and '@wyco/core'.",
                "- Export an RxJS Observable matching the declared output_schema as `export default` (do NOT call .subscribe() yourself).",
                "- Call `notify('alert', ...)` via `tap(...)` when alerts fire.",
            ].join("\n"),
        },
        {
            role: "user",
            content: [
                "Daemon-generated Environment declarations for watcher.ts:",
                "```ts",
                watcherDts,
                "```",
                "",
                "Declared watcher.output_schema (your default export Observable must emit values matching this exact schema, no extra properties):",
                "```json",
                JSON.stringify(watcherOutputSchema, null, 2),
                "```",
                "",
                "Task: Watch `metricsWatch({ intervalMs: 2500 })` for `tempC > 75` (throttled 15s) and poll `sharesList({})` via `timer(0, 60000)` + `switchMap` for any share with `usedPct >= 90`. Merge both alert streams, call `notify('alert', ...)` via `tap`, and export the merged Observable as `export default`.",
            ].join("\n"),
        },
    ];

    let watcherCompiled = false;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        console.log(`[wyco-qwen-demo] Authoring watcher.ts (attempt ${attempt}/${MAX_ATTEMPTS})...`);
        const res = await chatCompletion({
            baseUrl: LLM_BASE_URL,
            model,
            messages: watcherMessages,
            temperature: TEMPERATURE,
            maxTokens: MAX_TOKENS,
        });
        const watcherCode = extractCodeBlock(res.content, ["ts", "typescript"]);
        const srcRes = await fetch(`${DAEMON_URL}/apps/${encodeURIComponent(appId)}/source`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...AUTH },
            body: JSON.stringify({ watcher: watcherCode }),
        });
        const body = await srcRes.json();
        if (srcRes.ok) {
            watcherCompiled = true;
            console.log(
                `[wyco-qwen-demo] ✔ watcher.ts typechecked & bundled (${res.latencyMs}ms, ${res.tokensPerSec ?? "?"} tok/s)`,
            );
            break;
        }
        console.log(`[wyco-qwen-demo] ✖ watcher.ts compiler errors:`, body);
        watcherMessages.push({ role: "assistant", content: res.content });
        watcherMessages.push({
            role: "user",
            content: `Daemon compiler errors:\n${JSON.stringify(body, null, 2)}\nFix all errors and return ONLY the corrected TypeScript inside a \`\`\`ts code block.`,
        });
    }

    if (!watcherCompiled) {
        throw new Error("Failed to compile Qwen's watcher.ts");
    }

    // 4. Author view.tsx against daemon-generated .d.ts (with tsc feedback loop)
    const viewMessages: ChatMessage[] = [
        {
            role: "system",
            content: [
                "You are authoring `view.tsx` for a wyco sandboxed React 19 iframe using standard React and RxJS 7.",
                "Output ONLY valid TSX code inside a ```tsx code block.",
                "Rules:",
                "- Only import from 'react', 'rxjs', '@wyco/nas', '@wyco/app', and '@wyco/core'.",
                "- Do NOT use explicit `: JSX.Element` return type annotations (React 19; let TypeScript infer the return type).",
                "- `@wyco/app` exports `watcher$` as a live Observable constant — subscribe directly, NEVER call `watcher$()`.",
                "- `fanSetTargetTemp` and `serviceRestart` return Promises — await them in button handlers.",
                "- Respect all JSDoc @minimum/@maximum/@default constraints in the `.d.ts`.",
                "- Clean up every RxJS subscription with `.unsubscribe()` in `useEffect`.",
                "- Base styles already cover plain HTML elements in light and dark. Use few inline styles, no page background, and the classes row, grid, card, big, muted, good, warn, bad; quiet and danger on buttons. Keep it under ~120 lines.",
            ].join("\n"),
        },
        {
            role: "user",
            content: [
                "Daemon-generated Environment declarations for view.tsx:",
                "```ts",
                viewDts,
                "```",
                "",
                "Task: Build a compact NAS Dashboard React component (`export default function NasDashboard()`) that displays live CPU%/temp from `metricsWatch({ intervalMs: 2000 })`, share capacity from `sharesList({})`, live watcher alerts from `watcher$`, a fan target temp control respecting the JSDoc min/max/default bounds (`fanSetTargetTemp`), a button to read `/mnt/pool0/backups/status.log` via `filesRead`, and a button to restart `'smb'` via `serviceRestart({ name: 'smb' })`.",
            ].join("\n"),
        },
    ];

    let viewCompiled = false;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        console.log(`[wyco-qwen-demo] Authoring view.tsx (attempt ${attempt}/${MAX_ATTEMPTS})...`);
        const res = await chatCompletion({
            baseUrl: LLM_BASE_URL,
            model,
            messages: viewMessages,
            temperature: TEMPERATURE,
            maxTokens: MAX_TOKENS,
        });
        const viewCode = extractCodeBlock(res.content, ["tsx", "ts", "typescript"]);
        const srcRes = await fetch(`${DAEMON_URL}/apps/${encodeURIComponent(appId)}/source`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...AUTH },
            body: JSON.stringify({ view: viewCode }),
        });
        const body = await srcRes.json();
        if (srcRes.ok) {
            viewCompiled = true;
            console.log(
                `[wyco-qwen-demo] ✔ view.tsx typechecked & bundled (${res.latencyMs}ms, ${res.tokensPerSec ?? "?"} tok/s)`,
            );
            break;
        }
        console.log(`[wyco-qwen-demo] ✖ view.tsx compiler errors:`, body);
        viewMessages.push({ role: "assistant", content: res.content });
        viewMessages.push({
            role: "user",
            content: `Daemon compiler errors:\n${JSON.stringify(body, null, 2)}\nFix all errors and return ONLY the corrected TSX inside a \`\`\`tsx code block.`,
        });
    }

    if (!viewCompiled) {
        throw new Error("Failed to compile Qwen's view.tsx");
    }

    console.log(`\n🎉 Qwen successfully planned, authored, and compiled "${appId}" with 0 bytes of user data!`);
    console.log(`👉 Open the Trusted Shell at ${DAEMON_URL}/ (not signed in? run: pnpm shell:pair) to review, approve, start the Deno watcher, and mount Qwen's sandboxed NAS dashboard!`);
}

main().catch((err) => {
    console.error("[wyco-qwen-demo] Failed:", err);
    process.exit(1);
});
