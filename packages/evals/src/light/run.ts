/**
 * Measures how well a model writes apps that change a light: whether they begin and end when they should,
 * and get along with another app that wants the light too. The model knows only what wyco's MCP server says.
 *
 *   WYCO_EVAL_RUNS=5 pnpm --filter @wyco/evals eval:light
 *
 * WYCO_EVAL_TASKS=focus-mode,moods-panel runs only those.
 */
import { Browser, findBrowser, RenderChecker } from "@wyco/daemon";
import { chatCompletion } from "../client.js";
import type { Model } from "../episode/agent.js";
import { closingLines, measure } from "../measure.js";
import { median } from "../runner.js";
import { runLightEpisode, type LightResult } from "./episode.js";
import { LIGHT_TASKS } from "./tasks.js";

const failedRules = ({ checks }: LightResult) => checks.filter(({ passed }) => !passed).map(({ rule }) => rule);
const isRight = (result: LightResult) => !result.isMissing && failedRules(result).length === 0;

function tableRow(label: string, results: LightResult[]): string {
    const count = (matches: (result: LightResult) => boolean) => `${results.filter(matches).length}/${results.length}`;
    const middle = (value: (result: LightResult) => number) => median(results.map(value));
    return [
        label.padEnd(18),
        count(isRight).padEnd(6),
        count(({ isMissing }) => isMissing).padEnd(8),
        count(({ refused }) => refused > 0).padEnd(8),
        count(({ unsubmitted }) => unsubmitted.length > 0).padEnd(8),
        String(middle(({ steps }) => steps)).padEnd(6),
        String(middle(({ completionTokens }) => completionTokens)).padEnd(8),
        String(middle(({ promptTokens }) => promptTokens)).padEnd(8),
        (middle(({ ms }) => ms) / 1000).toFixed(0),
    ].join(" ");
}

function report(results: LightResult[]): string {
    if (results.length === 0) {
        return "No request ran to its end.";
    }
    const lines = ["request            right  missing  refused  drafts   steps  tokens   context  seconds"];
    for (const { id } of LIGHT_TASKS) {
        const own = results.filter(({ task }) => task === id);
        if (own.length > 0) {
            lines.push(tableRow(id, own));
        }
    }
    lines.push(tableRow("all", results), "", "What went wrong:");
    for (const { id } of LIGHT_TASKS) {
        const rules = results.filter(({ task }) => task === id).flatMap(failedRules);
        for (const rule of new Set(rules)) {
            lines.push(`${String(rules.filter((other) => other === rule).length).padStart(3)}  ${id}: ${rule}`);
        }
    }
    return lines.join("\n");
}

async function main() {
    const wanted = process.env.WYCO_EVAL_TASKS?.split(",");
    const tasks = LIGHT_TASKS.filter(({ id }) => !wanted || wanted.includes(id));
    if (tasks.length === 0) {
        throw new Error(`Choose from ${LIGHT_TASKS.map(({ id }) => id).join(", ")}.`);
    }
    const executable = findBrowser();
    if (!executable) {
        throw new Error("No Chrome or Chromium is installed, so nobody could see the views.");
    }

    const browser = new Browser(executable);
    const renderChecker = new RenderChecker();
    try {
        const measured = await measure<LightResult>({
            name: "light",
            trialsOf: () =>
                tasks.map((task) => ({
                    id: task.id,
                    start: (llm) => {
                        const model: Model = (messages, tools) =>
                            chatCompletion({ ...llm, messages, tools, timeoutMs: 240_000 });
                        return runLightEpisode(task, { model, browser, renderChecker });
                    },
                })),
            outcomeOf: (result) => (result.isMissing ? "nothing to try" : failedRules(result).join("; ") || "right"),
        });
        console.log(`\n${report(measured.trials)}\n\n${closingLines(measured)}`);
    } finally {
        await renderChecker.close();
        await browser.kill();
    }
}

await main();
