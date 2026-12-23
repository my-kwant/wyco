/**
 * Measures what each view library adds. The model writes the same views with no library, with
 * each one, and with both; every view goes through the daemon's own compiler and render check.
 *
 *   WYCO_EVAL_RUNS=4 pnpm --filter @wyco/evals eval:views
 *
 * WYCO_EVAL_SETUPS=tailwind,both measures only those.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ApplicationManifest, CapabilityDescriptor, JsonSchema } from "@wyco/core";
import { viewGuide, type ViewLibrary } from "@wyco/core/view";
import { RenderChecker, bundleViewComponent, generateComponentEnvironment } from "@wyco/daemon";
import { chatCompletion, extractCodeBlock, resolveModel, type ChatMessage } from "./client.js";

const SETUPS: Record<string, ViewLibrary[]> = {
    none: [],
    recharts: ["recharts"],
    tailwind: ["tailwind"],
    both: ["recharts", "tailwind"],
};

const object = (properties: Record<string, JsonSchema>): JsonSchema => ({
    type: "object",
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
});

const list = (items: JsonSchema): JsonSchema => ({ type: "array", items });

const text: JsonSchema = { type: "string" };
const number: JsonSchema = { type: "number", minimum: 0, maximum: 100 };

function capability(id: string, shape: "request" | "stream", output: JsonSchema): CapabilityDescriptor {
    return {
        id,
        server_id: "nas",
        description: id,
        shape,
        labels: ["sensitive"],
        effect: "none",
        input_schema: { type: "object", properties: {} },
        output_schema: output,
        tiers: { full: { reduce: "full" } },
        tier_order: ["full"],
        attested: true,
    };
}

const REGISTRY = new Map(
    [
        capability("nas.metrics.watch", "stream", object({ cpuPct: number, tempC: number })),
        capability("nas.shares.list", "request", list(object({ name: text, usedPct: number }))),
    ].map((c) => [c.id, c]),
);

interface ViewTask {
    id: string;
    prompt: string;
    props?: JsonSchema;
    capabilities?: string[];
    /** What must be visible, in any order. Charts may leave out labels that do not fit. */
    shows: RegExp[];
    /** Lines a line chart must draw. Bars are not counted: they can also be plain elements. */
    lines?: number;
}

const TASKS: ViewTask[] = [
    {
        id: "chart-props",
        prompt: "Show `title` as a heading, then one line chart with two lines, visits and orders, by day. The chart needs axis labels and a legend. Below it, show the total of each.",
        props: object({ title: text, points: list(object({ day: text, visits: number, orders: number })) }),
        shows: [/Title 1/, /Day \d/],
        lines: 2,
    },
    {
        id: "live-nas",
        prompt: "Show a live line chart of the last 60 `cpuPct` readings from `metricsWatch({})`, the latest `tempC` as a large number, and a bar chart of `usedPct` for each share from `sharesList({})`, with the share names.",
        capabilities: ["nas.metrics.watch", "nas.shares.list"],
        shows: [/Name \d/],
        lines: 1,
    },
    {
        id: "comparison",
        prompt: "Compare laptops side by side as cards that wrap on narrow screens. Each card has the name, price, a rating out of 100 as a bar, and its pros and cons as two lists. Mark the card with the best rating.",
        props: object({
            laptops: list(object({ name: text, price: number, rating: number, pros: list(text), cons: list(text) })),
        }),
        shows: [/Name 1/, /Name 6/],
    },
];

interface Trial {
    setup: string;
    task: string;
    run: number;
    /** One entry per attempt; an empty list of problems is a pass. */
    attempts: { problems: string[]; code: string; tokens: number; ms: number }[];
    bundleKb?: number;
    compileMs?: number;
}

const checker = new RenderChecker();

function manifestFor(task: ViewTask): ApplicationManifest {
    const capabilities = task.capabilities ?? [];
    const manifest: ApplicationManifest = {
        id: `app_${task.id.replace(/-/g, "_")}`,
        name: task.id,
        version: "1.0.0",
        purpose: task.id,
        capabilities: capabilities.map((id) => ({ id, tier: "full" })),
        components: {
            view: {
                entry: "view.tsx",
                runtime: "browser_iframe",
                allowed_capabilities: capabilities,
            },
        },
    };

    if (task.props) {
        manifest.components.view!.props_schema = task.props;
    }
    return manifest;
}

function systemPrompt(libraries: ViewLibrary[]): string {
    let imports =
        "Import only from react, rxjs, @wyco/app, the @wyco modules declared. There is no other library, so draw charts as inline SVG.";
    if (libraries.includes("recharts")) {
        imports =
            "Import only from react, rxjs, @wyco/app, the @wyco modules declared, and recharts. There is no other library.";
    }

    return [
        "You write `view.tsx`, a React 19 component that runs in a sandboxed iframe, against the declarations you are given.",
        "Reply with only the code, in one ```tsx block. Default-export the component. Unsubscribe from every Observable in the useEffect cleanup.",
        imports,
        viewGuide(libraries),
    ].join("\n");
}

/** Opens a compiled view, and compares what it shows with what the task asked for. */
async function findRenderProblems(
    task: ViewTask,
    manifest: ApplicationManifest,
    bundle: string,
): Promise<string[]> {
    const report = await checker.check({ manifest, registry: REGISTRY, bundle });
    if (report.status === "not_checked") {
        throw new Error(`Not checked: ${report.reason}`);
    }

    const problems = [...(report.problems ?? [])];

    const text = report.text ?? "";
    if (!task.shows.every((part) => part.test(text))) {
        problems.push(`Expected data is missing. The view shows: ${text.slice(0, 200)}`);
    }

    const drawn = report.drawn?.lines ?? 0;
    const expected = task.lines ?? 0;
    if (drawn < expected) {
        problems.push(`The line chart is incomplete: ${drawn} of ${expected} lines drawn.`);
    }

    return problems;
}

/** The model writes one view, and gets one chance to fix what the checks report. */
async function runTrial(
    task: ViewTask,
    setup: string,
    run: number,
    llm: { baseUrl: string; model: string },
): Promise<Trial> {
    const libraries = SETUPS[setup];
    const manifest = manifestFor(task);
    const env = generateComponentEnvironment(manifest, "view", REGISTRY);

    const messages: ChatMessage[] = [
        { role: "system", content: systemPrompt(libraries) },
        { role: "user", content: `\`\`\`ts\n${env.dts}\n\`\`\`\n\n${task.prompt}` },
    ];
    const trial: Trial = { setup, task: task.id, run, attempts: [] };

    for (let attempt = 0; attempt < 2; attempt++) {
        const reply = await chatCompletion({ ...llm, messages, timeoutMs: 240_000 });
        const code = extractCodeBlock(reply.content, ["tsx", "ts", "typescript"]);

        const start = performance.now();
        const built = await bundleViewComponent(manifest, REGISTRY, code, libraries);
        const compileMs = Math.round(performance.now() - start);

        const problems = [...built.diagnostics, ...(built.warnings ?? [])];
        if (built.code) {
            problems.push(...(await findRenderProblems(task, manifest, built.code)));
        }

        trial.attempts.push({
            problems,
            code,
            tokens: reply.completionTokens ?? 0,
            ms: reply.latencyMs,
        });

        if (problems.length === 0) {
            trial.bundleKb = Math.round(built.code!.length / 1024);
            trial.compileMs = compileMs;
            break;
        }

        messages.push(
            { role: "assistant", content: reply.content },
            {
                role: "user",
                content: `Fix these problems and reply with the whole file:\n${problems.join("\n")}`,
            },
        );
    }

    return trial;
}

function median(values: number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
}

/** How many trials passed within the first `attempts` attempts. */
function countPassed(trials: Trial[], attempts: number): number {
    const passed = trials.filter((trial) =>
        trial.attempts.slice(0, attempts).some((a) => a.problems.length === 0),
    );
    return passed.length;
}

function tableRow(setup: string, trials: Trial[]): string {
    const first = trials.map((trial) => trial.attempts[0]);
    const built = trials.filter((trial) => trial.bundleKb);

    let bundleKb = "-";
    let compileMs = "-";
    if (built.length > 0) {
        bundleKb = String(median(built.map((trial) => trial.bundleKb!)));
        compileMs = String(median(built.map((trial) => trial.compileMs!)));
    }

    return [
        setup.padEnd(9),
        `${countPassed(trials, 1)}/${trials.length}`.padEnd(10),
        `${countPassed(trials, 2)}/${trials.length}`.padEnd(10),
        String(median(first.map((a) => a.code.length))).padEnd(11),
        String(median(first.map((a) => a.tokens))).padEnd(7),
        (median(first.map((a) => a.ms)) / 1000).toFixed(0).padEnd(8),
        bundleKb.padEnd(10),
        compileMs,
    ].join(" ");
}

function table(trials: Trial[]): string {
    const lines = [
        "setup     first try  after fix  code chars  tokens  seconds  bundle KB  compile ms",
    ];
    for (const setup of Object.keys(SETUPS)) {
        const own = trials.filter((trial) => trial.setup === setup);
        if (own.length > 0) {
            lines.push(tableRow(setup, own));
        }
    }
    return lines.join("\n");
}

/** Such as `ok`, or `Nothing is visible. -> ok` when the second attempt passed. */
function outcomeOf(trial: Trial): string {
    const outcomes = trial.attempts.map(({ problems }) => problems[0]?.slice(0, 140) ?? "ok");
    return outcomes.join(" -> ");
}

async function main() {
    const baseUrl = process.env.WYCO_EVAL_BASE_URL ?? "http://127.0.0.1:8080/v1";
    const model = await resolveModel(baseUrl, process.env.WYCO_EVAL_MODEL);
    const runs = Number(process.env.WYCO_EVAL_RUNS ?? 1);

    const setups = process.env.WYCO_EVAL_SETUPS?.split(",") ?? Object.keys(SETUPS);
    const unknown = setups.filter((setup) => !SETUPS[setup]);
    if (unknown.length > 0) {
        throw new Error(`Unknown setup: ${unknown.join(", ")}`);
    }

    const resultsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "../results");
    fs.mkdirSync(resultsDir, { recursive: true });
    const file = path.join(resultsDir, `views-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);

    const trials: Trial[] = [];
    // Setups take turns, so a change in the model's speed affects all of them
    for (let run = 1; run <= runs; run++) {
        for (const task of TASKS) {
            for (const setup of setups) {
                const trial = await runTrial(task, setup, run, { baseUrl, model });
                trials.push(trial);

                fs.writeFileSync(file, `${JSON.stringify({ model, trials }, null, 2)}\n`);
                console.log(`${run} ${task.id} ${setup}: ${outcomeOf(trial)}`);
            }
        }
    }

    await checker.close();
    console.log(`\n${table(trials)}\n\n${file}`);
}

await main();
