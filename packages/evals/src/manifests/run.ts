/**
 * Measures how well a model writes manifests as applications grow, in each form the manifest
 * could take. A manifest that breaks the rules of its form goes back to the model, as the daemon
 * would send it back. One that asks for the wrong access does not: only the user could notice.
 *
 *   WYCO_EVAL_RUNS=5 pnpm --filter @wyco/evals eval:manifests
 *
 * WYCO_EVAL_FORMS=split,nested and WYCO_EVAL_TASKS=two-pairs measure only those. Some requests
 * can only be answered in one form, and the others skip them.
 * WYCO_EVAL_RULE="Never …" adds a rule to the ones the model gets.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chatCompletion, extractCodeBlock, resolveModel } from "../client.js";
import { MANIFEST_FORMS } from "./forms.js";
import { readManifest, startingMessages } from "./prompts.js";
import { MANIFEST_TASKS, grade, type ManifestTask, type Mistake } from "./tasks.js";
import { median } from "../runner.js";

const MAX_ATTEMPTS = 3;

interface Attempt {
    problems: string[];
    manifest: string;
    tokens: number;
    ms: number;
}

export interface Trial {
    form: string;
    task: string;
    run: number;
    attempts: Attempt[];
    /** In the first manifest that follows the rules. Missing if none did. */
    mistakes?: Mistake[];
}

async function runTrial(
    task: ManifestTask,
    formName: string,
    run: number,
    llm: { baseUrl: string; model: string },
): Promise<Trial> {
    const form = MANIFEST_FORMS[formName];
    const messages = startingMessages(task, form, process.env.WYCO_EVAL_RULE ? [process.env.WYCO_EVAL_RULE] : []);
    const trial: Trial = { form: formName, task: task.id, run, attempts: [] };

    while (trial.attempts.length < MAX_ATTEMPTS) {
        const reply = await chatCompletion({ ...llm, messages, timeoutMs: 240_000 });
        const manifest = extractCodeBlock(reply.content, ["json"]);
        const { app, problems } = readManifest(form, manifest, task);

        trial.attempts.push({ problems, manifest, tokens: reply.completionTokens ?? 0, ms: reply.latencyMs });
        if (app) {
            trial.mistakes = grade(task, app);
            break;
        }

        messages.push(
            { role: "assistant", content: reply.content },
            {
                role: "user",
                content: `The manifest was refused. Fix these problems and reply with the whole manifest:\n${problems.join("\n")}`,
            },
        );
    }

    return trial;
}

const asksTooMuch = (trial: Trial) => trial.mistakes?.some((mistake) => mistake.kind === "too_much") ?? false;
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

function tableRow(label: string, trials: Trial[]): string {
    const count = (matches: (trial: Trial) => boolean) => `${trials.filter(matches).length}/${trials.length}`;
    const last = trials.map((trial) => trial.attempts[trial.attempts.length - 1]);

    return [
        label.padEnd(27),
        count((trial) => trial.attempts[0].problems.length === 0).padEnd(10),
        count((trial) => trial.mistakes !== undefined).padEnd(8),
        count((trial) => trial.mistakes?.length === 0).padEnd(13),
        count(asksTooMuch).padEnd(10),
        String(median(last.map((attempt) => attempt.manifest.length))).padEnd(7),
        String(median(trials.map((trial) => sum(trial.attempts.map((a) => a.tokens))))).padEnd(7),
        (median(trials.map((trial) => sum(trial.attempts.map((a) => a.ms)))) / 1000).toFixed(0),
    ].join(" ");
}

/** One row for each form, then one for each request and form. */
function table(trials: Trial[]): string {
    const lines = ["form                        first try  valid    right access  too much   chars   tokens  seconds"];
    const forms = Object.keys(MANIFEST_FORMS).filter((form) => trials.some((trial) => trial.form === form));

    for (const form of forms) {
        lines.push(tableRow(form, trials.filter((trial) => trial.form === form)));
    }
    for (const task of MANIFEST_TASKS) {
        for (const form of forms) {
            const own = trials.filter((trial) => trial.task === task.id && trial.form === form);
            if (own.length > 0) {
                lines.push(tableRow(`${task.id} ${form}`, own));
            }
        }
    }
    return lines.join("\n");
}

/** Such as `refused (…) -> right`. */
function outcomeOf(trial: Trial): string {
    const refused = trial.attempts
        .filter((attempt) => attempt.problems.length > 0)
        .map((attempt) => `refused (${attempt.problems[0].slice(0, 160)})`);

    if (trial.mistakes) {
        refused.push(trial.mistakes.map((mistake) => `${mistake.kind}: ${mistake.text}`).join("; ") || "right");
    }
    return refused.join(" -> ");
}

/** The names asked for in the environment, or all of them. */
function chosen(variable: string, all: string[]): string[] {
    const names = process.env[variable]?.split(",") ?? all;
    const unknown = names.filter((name) => !all.includes(name));
    if (unknown.length > 0) {
        throw new Error(`${variable}: there is no ${unknown.join(", ")}. Choose from ${all.join(", ")}.`);
    }
    return names;
}

async function main() {
    const baseUrl = process.env.WYCO_EVAL_BASE_URL ?? "http://127.0.0.1:8080/v1";
    const model = await resolveModel(baseUrl, process.env.WYCO_EVAL_MODEL);
    const runs = Number(process.env.WYCO_EVAL_RUNS ?? 1);
    const forms = chosen("WYCO_EVAL_FORMS", Object.keys(MANIFEST_FORMS));
    const tasks = chosen("WYCO_EVAL_TASKS", MANIFEST_TASKS.map((task) => task.id));

    const resultsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../results");
    fs.mkdirSync(resultsDir, { recursive: true });
    const file = path.join(resultsDir, `manifests-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);

    const trials: Trial[] = [];
    // Forms take turns, so a change in the model's speed affects all of them
    for (let run = 1; run <= runs; run++) {
        for (const task of MANIFEST_TASKS.filter((t) => tasks.includes(t.id))) {
            for (const form of forms.filter((name) => !task.onlyIn || task.onlyIn === name)) {
                const trial = await runTrial(task, form, run, { baseUrl, model });
                trials.push(trial);

                fs.writeFileSync(file, `${JSON.stringify({ model, rule: process.env.WYCO_EVAL_RULE, trials }, null, 2)}\n`);
                console.log(`${run} ${task.id} ${form}: ${outcomeOf(trial)}`);
            }
        }
    }

    console.log(`\n${table(trials)}\n\n${file}`);
}

await main();
