import path from "node:path";
import { fileURLToPath } from "node:url";
import { formatReportTable, runEvalSuite } from "./runner.js";

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function main() {
    const baseUrl = process.env.WYCO_EVAL_BASE_URL ?? "http://127.0.0.1:8080/v1";
    const model = process.env.WYCO_EVAL_MODEL;
    const apiKey = process.env.WYCO_EVAL_API_KEY;
    const maxAttempts = Number(process.env.WYCO_EVAL_MAX_ATTEMPTS ?? 2);
    const maxTokens = Number(process.env.WYCO_EVAL_MAX_TOKENS ?? 16384);
    const temperature = Number(process.env.WYCO_EVAL_TEMPERATURE ?? 1.0);
    const topP = Number(process.env.WYCO_EVAL_TOP_P ?? 0.95);
    const topK = Number(process.env.WYCO_EVAL_TOP_K ?? 20);
    const runs = Math.max(1, Number(process.env.WYCO_EVAL_RUNS ?? 1));
    const taskFilter = process.env.WYCO_EVAL_TASKS
        ? process.env.WYCO_EVAL_TASKS.split(",").map((s) => s.trim()).filter(Boolean)
        : undefined;

    const resultsDir = path.join(pkgRoot, "results");

    console.log(
        `Running wyco evals against ${baseUrl} (${runs} run${runs > 1 ? "s" : ""}, temp=${temperature}, top_p=${topP}, top_k=${topK})...`,
    );

    const reports = [];
    for (let r = 1; r <= runs; r++) {
        if (runs > 1) {
            console.log(`\n--- Run ${r}/${runs} ---`);
        }
        const report = await runEvalSuite({
            baseUrl,
            model,
            apiKey,
            temperature,
            topP,
            topK,
            maxTokens,
            maxAttempts,
            taskFilter,
            resultsDir,
        });
        reports.push(report);
        console.log("\n" + formatReportTable(report));
    }

    if (reports.length > 1) {
        const total = reports.reduce((s, r) => s + r.summary.totalTasks, 0);
        const p1 = reports.reduce((s, r) => s + r.summary.passAt1Count, 0);
        const pf = reports.reduce((s, r) => s + r.summary.passWithFeedbackCount, 0);
        console.log(
            `\n=== Aggregate (${runs} runs) ===\nPass@1: ${p1}/${total} (${Math.round((p1 / total) * 100)}%) · Pass@${maxAttempts} (fb): ${pf}/${total} (${Math.round((pf / total) * 100)}%)`,
        );
    }
}

main().catch((err) => {
    console.error("Eval run failed:", err);
    process.exit(1);
});
