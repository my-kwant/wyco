import path from "node:path";
import { fileURLToPath } from "node:url";
import { formatReportTable, runEvalSuite } from "./runner.js";

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function main() {
    const baseUrl = process.env.WYCO_EVAL_BASE_URL ?? "http://127.0.0.1:8080/v1";
    const model = process.env.WYCO_EVAL_MODEL;
    const apiKey = process.env.WYCO_EVAL_API_KEY;
    const maxAttempts = Number(process.env.WYCO_EVAL_MAX_ATTEMPTS ?? 2);
    const maxTokens = Number(process.env.WYCO_EVAL_MAX_TOKENS ?? 4096);
    const temperature = Number(process.env.WYCO_EVAL_TEMPERATURE ?? 0);
    const taskFilter = process.env.WYCO_EVAL_TASKS
        ? process.env.WYCO_EVAL_TASKS.split(",").map((s) => s.trim()).filter(Boolean)
        : undefined;

    const resultsDir = path.join(pkgRoot, "results");

    console.log(`Running wyco evals against ${baseUrl}...`);
    const report = await runEvalSuite({
        baseUrl,
        model,
        apiKey,
        temperature,
        maxTokens,
        maxAttempts,
        taskFilter,
        resultsDir,
    });

    console.log("\n" + formatReportTable(report));
}

main().catch((err) => {
    console.error("Eval run failed:", err);
    process.exit(1);
});
