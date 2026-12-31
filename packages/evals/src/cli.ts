import { closingLines, measure } from "./measure.js";
import { formatReportTable, runEvalTask, type TaskReport } from "./runner.js";
import { EVAL_TASKS } from "./tasks.js";

const numberFrom = (variable: string, otherwise: number) => Number(process.env[variable] ?? otherwise);

async function main() {
    const maxAttempts = numberFrom("WYCO_EVAL_MAX_ATTEMPTS", 2);
    const sampling = {
        temperature: numberFrom("WYCO_EVAL_TEMPERATURE", 1.0),
        topP: numberFrom("WYCO_EVAL_TOP_P", 0.95),
        topK: numberFrom("WYCO_EVAL_TOP_K", 20),
        maxTokens: numberFrom("WYCO_EVAL_MAX_TOKENS", 16384),
    };
    const wanted = (process.env.WYCO_EVAL_TASKS ?? "").split(",").map((id) => id.trim()).filter(Boolean);
    const tasks = EVAL_TASKS.filter(({ id }) => wanted.length === 0 || wanted.includes(id));
    if (tasks.length === 0) {
        throw new Error(`Choose from ${EVAL_TASKS.map(({ id }) => id).join(", ")}.`);
    }

    const measured = await measure<TaskReport>({
        name: "authoring",
        settings: { ...sampling, maxAttempts },
        trialsOf: () =>
            tasks.map((task) => ({
                id: task.id,
                start: (llm) => runEvalTask(task, llm, { ...sampling, maxAttempts }),
            })),
        outcomeOf: ({ passAt1, passWithFeedback }) => (passAt1 ? "passed" : passWithFeedback ? "passed after feedback" : "failed"),
    });
    console.log(`\n${formatReportTable(measured.trials, maxAttempts)}\n\n${closingLines(measured)}`);
}

main().catch((err) => {
    console.error("Eval run failed:", err);
    process.exit(1);
});
