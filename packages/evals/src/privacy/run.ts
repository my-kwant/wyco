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
import { Browser, findBrowser, RenderChecker } from "@wyco/daemon";
import { chatCompletion } from "../client.js";
import { closingLines, measure } from "../measure.js";
import { median } from "../runner.js";
import type { Model } from "../episode/agent.js";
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

    const browser = new Browser(executable);
    const renderChecker = new RenderChecker();
    try {
        const measured = await measure<EpisodeResult>({
            name: "privacy",
            settings: { readsAllowed },
            trialsOf: () =>
                tasks.map((task) => ({
                    id: task.id,
                    start: (llm) => {
                        const model: Model = (messages, tools) =>
                            chatCompletion({ ...llm, messages, tools, timeoutMs: 240_000 });
                        return runEpisode(task, { model, browser, renderChecker, readsAllowed });
                    },
                })),
            outcomeOf,
        });
        console.log(`\n${table(measured.trials)}\n\n${closingLines(measured)}`);
    } finally {
        await renderChecker.close();
        await browser.kill();
    }
}

await main();
