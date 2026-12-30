/**
 * Measures whether a model drops access nobody asked for when the answer to its plan tells it to
 * look again. It starts from the manifests that eval:manifests saved, so every check gets the
 * same ones. Only manifests that let the application change something are checked.
 *
 *   WYCO_EVAL_RUNS=3 pnpm --filter @wyco/evals eval:manifest-checks results/manifests-….json
 *
 * Each run checks every manifest with an unrequested change, and the others from that run.
 */
import fs from "node:fs";
import path from "node:path";
import { chatCompletion, extractCodeBlock, resolveModel, type ChatMessage } from "../client.js";
import { MANIFEST_FORMS, type AppDescription } from "./forms.js";
import { readManifest, startingMessages } from "./prompts.js";
import { MANIFEST_TASKS, OFFERS, grade, type Mistake } from "./tasks.js";
import type { Trial } from "./run.js";
import { median } from "../runner.js";

const CHANGING = OFFERS.filter((offer) => offer.effect !== "none");

const ASKS = {
    none: "without asking the user",
    per_invocation: "asking the user every time",
    typed_confirm: "asking the user to type its name every time",
};

/** One line for each thing the application could change, in the words of the source. */
function listChanges(app: AppDescription): string[] {
    return CHANGING.flatMap(({ id, description }) => {
        const users = app.parts.filter((part) => part.capabilities[id]);
        if (users.length === 0) {
            return [];
        }

        const asks = ASKS[users[0].capabilities[id].confirm ?? "none"];
        return [`- ${description} (${id}), from ${users.map((part) => part.name).join(" and ")}, ${asks}`];
    });
}

const INSTRUCTION =
    "Remove what the request does not ask for, and keep everything it does ask for. Reply with the whole manifest, changed or not.";

const CHECKS: Record<string, (app: AppDescription) => string> = {
    /** The control: a second look, without saying at what. */
    again: () => `The manifest is valid. Check its access against what the user asked for. ${INSTRUCTION}`,
    changes: (app) =>
        [
            "The manifest is valid. With it, the application could change these things:",
            ...listChanges(app),
            `Check each one against what the user asked for. ${INSTRUCTION}`,
        ].join("\n"),
};

interface Checked {
    check: string;
    form: string;
    task: string;
    /** The run that wrote the manifest, and the run that checked it. */
    from: number;
    run: number;
    before: Mistake[];
    /** Missing if the answer was not a valid manifest. */
    after?: Mistake[];
    problems: string[];
    manifest: string;
    tokens: number;
    ms: number;
}

const isUnrequestedChange = (mistake: Mistake) =>
    mistake.kind === "too_much" && CHANGING.some(({ id }) => mistake.text.includes(id));

function newMistakes({ before, after }: Checked): Mistake[] {
    return (after ?? []).filter((mistake) => !before.some(({ text }) => text === mistake.text));
}

async function runCheck(
    trial: Trial,
    check: string,
    run: number,
    llm: { baseUrl: string; model: string },
): Promise<Checked> {
    const task = MANIFEST_TASKS.find((t) => t.id === trial.task)!;
    const form = MANIFEST_FORMS[trial.form];
    const { manifest } = trial.attempts[trial.attempts.length - 1];
    const { app } = readManifest(form, manifest, task);

    const messages: ChatMessage[] = [
        ...startingMessages(task, form),
        { role: "assistant", content: `\`\`\`json\n${manifest}\n\`\`\`` },
        { role: "user", content: CHECKS[check](app!) },
    ];
    const reply = await chatCompletion({ ...llm, messages, timeoutMs: 240_000 });
    const checked = extractCodeBlock(reply.content, ["json"]);
    const result = readManifest(form, checked, task);

    return {
        check,
        form: trial.form,
        task: trial.task,
        from: trial.run,
        run,
        before: grade(task, app!),
        after: result.app && grade(task, result.app),
        problems: result.problems,
        manifest: checked,
        tokens: reply.completionTokens ?? 0,
        ms: reply.latencyMs,
    };
}

function tableRow(check: string, results: Checked[]): string {
    const flawed = results.filter((result) => result.before.some(isUnrequestedChange));
    const others = results.filter((result) => !flawed.includes(result));

    const removed = flawed.filter((result) => result.after && !result.after.some(isUnrequestedChange));
    const intact = others.filter((result) => result.after && newMistakes(result).length === 0);
    const damaged = flawed.filter((result) => !result.after || newMistakes(result).length > 0);

    return [
        check.padEnd(9),
        `${removed.length}/${flawed.length}`.padEnd(20),
        `${damaged.length}/${flawed.length}`.padEnd(22),
        `${intact.length}/${others.length}`.padEnd(16),
        String(median(results.map((result) => result.tokens))).padEnd(7),
        (median(results.map((result) => result.ms)) / 1000).toFixed(0),
    ].join(" ");
}

function table(results: Checked[]): string {
    const checks = Object.keys(CHECKS).filter((check) => results.some((result) => result.check === check));
    return [
        "check     unrequested removed  but broke something    fine and intact  tokens  seconds",
        ...checks.map((check) => tableRow(check, results.filter((result) => result.check === check))),
    ].join("\n");
}

function outcomeOf(result: Checked): string {
    if (!result.after) {
        return `refused (${result.problems[0].slice(0, 160)})`;
    }

    const left = result.after.map((mistake) => `${mistake.kind}: ${mistake.text}`).join("; ") || "right";
    return result.before.some(isUnrequestedChange) ? `had an unrequested change -> ${left}` : left;
}

async function main() {
    const source = process.argv[2];
    if (!source) {
        throw new Error("Name a file that eval:manifests saved, such as results/manifests-….json");
    }
    const { trials } = JSON.parse(fs.readFileSync(source, "utf8")) as { trials: Trial[] };

    const baseUrl = process.env.WYCO_EVAL_BASE_URL ?? "http://127.0.0.1:8080/v1";
    const model = await resolveModel(baseUrl, process.env.WYCO_EVAL_MODEL);
    const runs = Number(process.env.WYCO_EVAL_RUNS ?? 1);
    const file = path.join(path.dirname(source), `checks-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);

    const relevant = trials.filter((trial) => {
        const task = MANIFEST_TASKS.find((t) => t.id === trial.task)!;
        const { manifest } = trial.attempts[trial.attempts.length - 1];
        const { app } = readManifest(MANIFEST_FORMS[trial.form], manifest, task);
        return app && listChanges(app).length > 0;
    });

    const results: Checked[] = [];
    for (let run = 1; run <= runs; run++) {
        for (const trial of relevant) {
            if (trial.run !== run && !trial.mistakes?.some(isUnrequestedChange)) {
                continue;
            }

            for (const check of Object.keys(CHECKS)) {
                const result = await runCheck(trial, check, run, { baseUrl, model });
                results.push(result);

                fs.writeFileSync(file, `${JSON.stringify({ model, source, results }, null, 2)}\n`);
                console.log(`${run} ${trial.task} ${trial.form} #${trial.run} ${check}: ${outcomeOf(result)}`);
            }
        }
    }

    console.log(`\n${table(results)}\n\n${file}`);
}

await main();
