import fs from "node:fs";
import path from "node:path";
import {
    chatCompletion,
    resolveModel,
    type ChatMessage,
} from "./client.js";
import { EVAL_TASKS, type CheckResult, type EvalTask } from "./tasks.js";

export interface AttemptReport {
    attempt: number;
    passed: boolean;
    latencyMs: number;
    promptTokens: number | null;
    completionTokens: number | null;
    tokensPerSec: number | null;
    finishReason: string | null;
    checks: CheckResult[];
    feedback: string;
    extractedCode: string;
    reasoningChars: number;
}

export interface TaskReport {
    taskId: string;
    category: EvalTask["category"];
    passAt1: boolean;
    passWithFeedback: boolean;
    attempts: AttemptReport[];
}

export interface EvalSuiteReport {
    timestamp: string;
    baseUrl: string;
    model: string;
    temperature: number;
    topP: number;
    topK: number;
    maxAttempts: number;
    summary: {
        totalTasks: number;
        passAt1Count: number;
        passAt1Rate: number;
        passWithFeedbackCount: number;
        passWithFeedbackRate: number;
        avgLatencyMs: number;
        avgTokensPerSec: number | null;
    };
    tasks: TaskReport[];
}

export interface RunSuiteOptions {
    baseUrl: string;
    model?: string;
    apiKey?: string;
    temperature?: number;
    topP?: number;
    topK?: number;
    maxTokens?: number;
    maxAttempts?: number;
    taskFilter?: readonly string[];
    resultsDir?: string;
}

export async function runEvalSuite(opts: RunSuiteOptions): Promise<EvalSuiteReport> {
    const model = await resolveModel(opts.baseUrl, opts.model, opts.apiKey);
    const maxAttempts = opts.maxAttempts ?? 2;
    const temperature = opts.temperature ?? 1.0;
    const topP = opts.topP ?? 0.95;
    const topK = opts.topK ?? 20;

    const selectedTasks =
        opts.taskFilter && opts.taskFilter.length > 0
            ? EVAL_TASKS.filter((t) => opts.taskFilter!.includes(t.id))
            : [...EVAL_TASKS];

    const taskReports: TaskReport[] = [];

    for (const task of selectedTasks) {
        const messages: ChatMessage[] = [
            { role: "system", content: task.systemPrompt },
            { role: "user", content: task.userPrompt },
        ];

        const attempts: AttemptReport[] = [];

        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            const completion = await chatCompletion({
                baseUrl: opts.baseUrl,
                model,
                apiKey: opts.apiKey,
                messages,
                temperature,
                topP,
                topK,
                maxTokens: opts.maxTokens ?? 16384,
            });

            const grade = await task.grade(completion.content);
            attempts.push({
                attempt,
                passed: grade.passed,
                latencyMs: completion.latencyMs,
                promptTokens: completion.promptTokens,
                completionTokens: completion.completionTokens,
                tokensPerSec: completion.tokensPerSec,
                finishReason: completion.finishReason,
                checks: grade.checks,
                feedback: grade.feedback,
                extractedCode: grade.extractedCode,
                reasoningChars: completion.reasoning?.length ?? 0,
            });

            if (grade.passed) {
                break;
            }

            if (attempt < maxAttempts) {
                messages.push({ role: "assistant", content: completion.content });
                messages.push({
                    role: "user",
                    content: [
                        "Your submission failed wyco's automated validation/compiler checks:",
                        grade.feedback,
                        "",
                        "Fix all reported issues and return ONLY the corrected code/JSON inside a single fenced code block.",
                    ].join("\n"),
                });
            }
        }

        taskReports.push({
            taskId: task.id,
            category: task.category,
            passAt1: attempts[0]?.passed ?? false,
            passWithFeedback: attempts.some((a) => a.passed),
            attempts,
        });
    }

    const allAttempts = taskReports.flatMap((t) => t.attempts);
    const totalTasks = taskReports.length;
    const passAt1Count = taskReports.filter((t) => t.passAt1).length;
    const passWithFeedbackCount = taskReports.filter((t) => t.passWithFeedback).length;

    const avgLatencyMs =
        allAttempts.length > 0
            ? Math.round(allAttempts.reduce((sum, a) => sum + a.latencyMs, 0) / allAttempts.length)
            : 0;

    const tpsValues = allAttempts
        .map((a) => a.tokensPerSec)
        .filter((v): v is number => v !== null);

    const avgTokensPerSec =
        tpsValues.length > 0
            ? Number((tpsValues.reduce((s, v) => s + v, 0) / tpsValues.length).toFixed(1))
            : null;

    const report: EvalSuiteReport = {
        timestamp: new Date().toISOString(),
        baseUrl: opts.baseUrl,
        model,
        temperature,
        topP,
        topK,
        maxAttempts,
        summary: {
            totalTasks,
            passAt1Count,
            passAt1Rate: totalTasks > 0 ? Number((passAt1Count / totalTasks).toFixed(3)) : 0,
            passWithFeedbackCount,
            passWithFeedbackRate:
                totalTasks > 0 ? Number((passWithFeedbackCount / totalTasks).toFixed(3)) : 0,
            avgLatencyMs,
            avgTokensPerSec,
        },
        tasks: taskReports,
    };

    if (opts.resultsDir) {
        fs.mkdirSync(opts.resultsDir, { recursive: true });
        const safeModel = model.replace(/[^a-zA-Z0-9._-]+/g, "_");
        const safeTs = report.timestamp.replace(/[:.]/g, "-");
        const outPath = path.join(opts.resultsDir, `${safeTs}_${safeModel}.json`);
        fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    }

    return report;
}

export function median(values: number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
}

export function formatReportTable(report: EvalSuiteReport): string {
    const lines: string[] = [
        `=== wyco Authoring Eval Baseline ===`,
        `Model:      ${report.model}`,
        `Endpoint:   ${report.baseUrl}`,
        `Sampling:   temp=${report.temperature} · top_p=${report.topP} · top_k=${report.topK}`,
        `Pass@1:     ${report.summary.passAt1Count}/${report.summary.totalTasks} (${Math.round(report.summary.passAt1Rate * 100)}%)`,
        `Pass@${report.maxAttempts} (fb): ${report.summary.passWithFeedbackCount}/${report.summary.totalTasks} (${Math.round(report.summary.passWithFeedbackRate * 100)}%)`,
        `Avg speed:  ${report.summary.avgLatencyMs} ms/call${report.summary.avgTokensPerSec !== null ? ` · ${report.summary.avgTokensPerSec} tok/s` : ""}`,
        ``,
    ];

    for (const task of report.tasks) {
        const last = task.attempts[task.attempts.length - 1];
        const status = task.passAt1
            ? "PASS@1"
            : task.passWithFeedback
              ? `PASS@${last.attempt}`
              : "FAIL  ";
        const tokInfo = last.completionTokens !== null ? `, ${last.completionTokens} tok` : "";
        const thinkInfo = last.reasoningChars > 0 ? `, think ${last.reasoningChars}ch` : "";
        const timing = `${last.latencyMs}ms${last.tokensPerSec ? ` (${last.tokensPerSec} tok/s${tokInfo}${thinkInfo})` : ""}`;
        lines.push(`${status}  ${task.taskId.padEnd(24)} ${timing}`);
        for (const chk of last.checks) {
            const mark = chk.passed ? "  ✔" : "  ✖";
            lines.push(`${mark} ${chk.name}${!chk.passed && chk.detail ? `: ${chk.detail}` : ""}`);
        }
    }

    return lines.join("\n");
}
