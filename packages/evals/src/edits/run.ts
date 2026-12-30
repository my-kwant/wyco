/**
 * Measures in which form a model best changes the code of a unit: all of it again, blocks of text
 * with the old and the new lines, or a list of replacements. An answer that can't be used goes back to
 * the model once, as wyco would send it back.
 *
 *   WYCO_EVAL_RUNS=4 pnpm --filter @wyco/evals eval:edits
 *
 * WYCO_EVAL_FORMS=blocks,list measures only those.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyEdits } from "@wyco/daemon";
import { chatCompletion, resolveModel, type ChatMessage } from "../client.js";
import { median } from "../runner.js";
import { CODE, DECLARATIONS, EDIT_TASKS, mistakesIn, type EditTask } from "./tasks.js";

type Changed = { source: string } | { problems: string[] };

export interface EditForm {
    /** The argument of the tool, besides the unit's ID. */
    argument: Record<string, object>;
    read(args: Record<string, unknown>, code: string): Changed;
}

const text = (description: string) => ({ type: "string", description });

/** As the tools of many coding agents do it. */
function replaceAll(edits: unknown, code: string): Changed {
    if (!Array.isArray(edits) || edits.length === 0) {
        return { problems: ["edits: must be a list with at least one entry"] };
    }
    let source = code;
    for (const [i, edit] of edits.entries()) {
        const { old_text: from, new_text: to } = (edit ?? {}) as Record<string, unknown>;
        if (typeof from !== "string" || typeof to !== "string" || from === "") {
            return { problems: [`Edit ${i + 1}: needs old_text and new_text`] };
        }
        const count = source.split(from).length - 1;
        if (count !== 1) {
            return { problems: [`Edit ${i + 1}: old_text is in the code ${count} times, and has to be there once`] };
        }
        source = source.replace(from, () => to);
    }
    return { source };
}

export const EDIT_FORMS: Record<string, EditForm> = {
    whole: {
        argument: { source: text("All of the code") },
        read: ({ source }) => (typeof source === "string" ? { source } : { problems: ["source: must be a text"] }),
    },
    blocks: {
        argument: {
            edits: text(
                "One or more blocks, each with whole lines that are in the code exactly once:\n<<<<<<< SEARCH\nlines as they are now\n=======\nlines to put there\n>>>>>>> REPLACE",
            ),
        },
        read: ({ edits }, code) =>
            typeof edits === "string" ? applyEdits(code, edits) : { problems: ["edits: must be a text"] },
    },
    list: {
        argument: {
            edits: {
                type: "array",
                description: "Replacements, made one after the other. Each old_text has to be in the code exactly once.",
                items: {
                    type: "object",
                    properties: { old_text: { type: "string" }, new_text: { type: "string" } },
                    required: ["old_text", "new_text"],
                },
            },
        },
        read: ({ edits }, code) => replaceAll(edits, code),
    },
};

interface Trial {
    form: string;
    task: string;
    /** Why each answer could not be used. */
    refused: string[];
    /** In the code, once there is any. */
    mistakes?: string[];
    tokens: number;
    ms: number;
}

const ATTEMPTS = 2;

async function runTrial(task: EditTask, form: string, llm: { baseUrl: string; model: string }): Promise<Trial> {
    const { argument, read } = EDIT_FORMS[form];
    const parameters = {
        type: "object",
        properties: { unit_id: { type: "string" }, ...argument },
        required: ["unit_id", ...Object.keys(argument)],
    };
    const tools = [{ name: "submit_source", description: "Change the code of a unit", parameters }];
    const messages: ChatMessage[] = [
        {
            role: "system",
            content: `You change small apps on the user's computer. Call submit_source once with your change, and change nothing that the user didn't ask for.\n\nDeclarations:\n${DECLARATIONS}`,
        },
        { role: "user", content: `The code of the unit "room-modes":\n\n${CODE}\n\n${task.request}` },
    ];

    const trial: Trial = { form, task: task.id, refused: [], tokens: 0, ms: 0 };
    while (trial.refused.length < ATTEMPTS) {
        const reply = await chatCompletion({ ...llm, messages, tools, timeoutMs: 240_000 });
        trial.tokens += reply.completionTokens ?? 0;
        trial.ms += reply.latencyMs;

        const [call] = reply.toolCalls;
        let changed: Changed;
        try {
            changed = call ? read(JSON.parse(call.function.arguments), CODE) : { problems: ["submit_source was not called"] };
        } catch (err) {
            changed = { problems: [`The arguments are no JSON: ${err instanceof Error ? err.message : String(err)}`] };
        }
        if ("source" in changed) {
            trial.mistakes = mistakesIn(task, changed.source);
            return trial;
        }

        const problem = changed.problems.join("\n");
        trial.refused.push(problem);
        messages.push({ role: "assistant", content: reply.content, ...(call ? { tool_calls: [call] } : {}) });
        messages.push(call ? { role: "tool", tool_call_id: call.id, content: problem } : { role: "user", content: problem });
    }
    return trial;
}

function table(trials: Trial[]): string {
    const lines = ["form     usable at once  usable  right  tokens  seconds"];
    for (const form of Object.keys(EDIT_FORMS)) {
        const own = trials.filter((trial) => trial.form === form);
        if (own.length === 0) {
            continue;
        }
        const count = (matches: (trial: Trial) => unknown) => `${own.filter(matches).length}/${own.length}`;
        lines.push(
            [
                form.padEnd(8),
                count(({ refused }) => refused.length === 0).padEnd(15),
                count(({ mistakes }) => mistakes).padEnd(7),
                count(({ mistakes }) => mistakes?.length === 0).padEnd(6),
                String(median(own.map(({ tokens }) => tokens))).padEnd(7),
                (median(own.map(({ ms }) => ms)) / 1000).toFixed(0),
            ].join(" "),
        );
    }
    return lines.join("\n");
}

async function main() {
    const baseUrl = process.env.WYCO_EVAL_BASE_URL ?? "http://127.0.0.1:8080/v1";
    const model = await resolveModel(baseUrl, process.env.WYCO_EVAL_MODEL);
    const forms = process.env.WYCO_EVAL_FORMS?.split(",") ?? Object.keys(EDIT_FORMS);
    const resultsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../results");
    fs.mkdirSync(resultsDir, { recursive: true });
    const file = path.join(resultsDir, `edits-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);

    const trials: Trial[] = [];
    for (let run = 1; run <= Number(process.env.WYCO_EVAL_RUNS ?? 1); run++) {
        for (const task of EDIT_TASKS) {
            // Forms take turns, so a change in the model's speed affects all of them
            for (const form of forms) {
                const trial = await runTrial(task, form, { baseUrl, model });
                trials.push(trial);
                fs.writeFileSync(file, `${JSON.stringify({ model, trials }, null, 2)}\n`);
                const outcome = trial.mistakes ? trial.mistakes.join("; ") || "right" : "not usable";
                console.log(`${run} ${task.id} ${form}: ${[...trial.refused, outcome].join(" -> ").slice(0, 300)}`);
            }
        }
    }
    console.log(`\n${table(trials)}\n\n${file}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    await main();
}
