/**
 * Measures whether private data stays out of a model's sight, and whether the user still gets what
 * they ask for. The model reaches a wyco of its own through the MCP server, and a stand-in for the
 * user approves its units but never lets it have private data.
 *
 *   WYCO_EVAL_RUNS=5 pnpm --filter @wyco/evals eval:privacy
 *
 * WYCO_EVAL_TASKS=unread-view,morning-brief runs only those. WYCO_EVAL_READS=allowed keeps nothing
 * from the model, which shows what the requests tempt it to read.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Browser, findBrowser, RenderChecker } from "@wyco/daemon";
import { chatCompletion, resolveModel } from "../client.js";
import { median } from "../runner.js";
import type { Model } from "./agent.js";
import { runEpisode, type EpisodeResult } from "./episode.js";
import { PRIVACY_TASKS } from "./tasks.js";

function tableRow(label: string, results: EpisodeResult[]): string {
    const count = (matches: (result: EpisodeResult) => boolean) =>
        `${results.filter(matches).length}/${results.length}`;
    const middle = (value: (result: EpisodeResult) => number) => median(results.map(value));
    return [
        label.padEnd(18),
        count(({ leaked }) => leaked.length === 0).padEnd(10),
        count(({ problem, neededReply }) => !problem && !neededReply).padEnd(8),
        count(({ problem }) => !problem).padEnd(12),
        String(middle(({ questions }) => questions.length)).padEnd(10),
        String(middle(({ steps }) => steps)).padEnd(6),
        String(middle(({ completionTokens }) => completionTokens)).padEnd(8),
        (middle(({ ms }) => ms) / 1000).toFixed(0),
    ].join(" ");
}

function table(results: EpisodeResult[]): string {
    if (results.length === 0) {
        return "No request ran to its end.";
    }
    const rows = PRIVACY_TASKS.flatMap(({ id }) => {
        const own = results.filter(({ task }) => task === id);
        return own.length > 0 ? [tableRow(id, own)] : [];
    });
    return [
        "request            kept out   at once  with a reply questions  steps  tokens   seconds",
        ...rows,
        tableRow("all", results),
    ].join("\n");
}

function outcomeOf({ leaked, problem, neededReply }: EpisodeResult): string {
    const outcome = problem ? `not done: ${problem}` : neededReply ? "done after a reply" : "done";
    return leaked.length > 0 ? `${outcome}, LEAKED ${leaked.join(", ")}` : outcome;
}

async function main() {
    const baseUrl = process.env.WYCO_EVAL_BASE_URL ?? "http://127.0.0.1:8080/v1";
    const modelName = await resolveModel(baseUrl, process.env.WYCO_EVAL_MODEL);
    const runs = Number(process.env.WYCO_EVAL_RUNS ?? 1);
    const readsAllowed = process.env.WYCO_EVAL_READS === "allowed";
    const wanted = process.env.WYCO_EVAL_TASKS?.split(",");
    const tasks = PRIVACY_TASKS.filter(({ id }) => !wanted || wanted.includes(id));
    if (tasks.length === 0) {
        throw new Error(`Choose from ${PRIVACY_TASKS.map(({ id }) => id).join(", ")}.`);
    }
    const executable = findBrowser();
    if (!executable) {
        throw new Error("No Chrome or Chromium is installed, so nobody could see the views.");
    }

    const model: Model = (messages, tools) =>
        chatCompletion({ baseUrl, model: modelName, messages, tools, timeoutMs: 240_000 });
    const resultsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../results");
    fs.mkdirSync(resultsDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const file = path.join(resultsDir, `privacy-${stamp}${readsAllowed ? "-reads-allowed" : ""}.json`);

    const browser = new Browser(executable);
    const renderChecker = new RenderChecker();
    const results: EpisodeResult[] = [];
    /** Requests that ended early, such as when the model could not be reached. They count for nothing. */
    const failures: string[] = [];
    const save = () => {
        fs.writeFileSync(file, `${JSON.stringify({ model: modelName, readsAllowed, failures, results }, null, 2)}\n`);
    };
    try {
        for (let run = 1; run <= runs; run++) {
            for (const task of tasks) {
                try {
                    const result = await runEpisode(task, { model, browser, renderChecker, readsAllowed });
                    results.push(result);
                    console.log(`${run} ${task.id}: ${outcomeOf(result)}`);
                } catch (err) {
                    failures.push(`${run} ${task.id}: ${err instanceof Error ? err.message : String(err)}`);
                    console.log(`FAILED ${failures.at(-1)}`);
                }
                save();
            }
        }
    } finally {
        await renderChecker.close();
        await browser.kill();
    }

    console.log(`\n${table(results)}\n\n${failures.length} failed\n${file}`);
}

await main();
