import { chatCompletion, type ChatMessage, type ModelServer } from "./client.js";
import type { CheckResult, EvalTask } from "./tasks.js";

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

export interface Sampling {
    temperature: number;
    topP: number;
    topK: number;
    maxTokens: number;
}

export async function runEvalTask(
    task: EvalTask,
    llm: ModelServer,
    { maxAttempts, ...sampling }: Sampling & { maxAttempts: number },
): Promise<TaskReport> {
    const messages: ChatMessage[] = [
        { role: "system", content: task.systemPrompt },
        { role: "user", content: task.userPrompt },
    ];
    const attempts: AttemptReport[] = [];

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const completion = await chatCompletion({ ...llm, ...sampling, messages });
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

        messages.push(
            { role: "assistant", content: completion.content },
            {
                role: "user",
                content: [
                    "Your submission failed wyco's automated validation/compiler checks:",
                    grade.feedback,
                    "",
                    "Fix all reported issues and return ONLY the corrected code/JSON inside a single fenced code block.",
                ].join("\n"),
            },
        );
    }

    return {
        taskId: task.id,
        category: task.category,
        passAt1: attempts[0]?.passed ?? false,
        passWithFeedback: attempts.some((a) => a.passed),
        attempts,
    };
}

export function median(values: number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
}

/** How a task went, with the checks of its last attempt. */
function linesOf(task: TaskReport): string[] {
    const last = task.attempts[task.attempts.length - 1];
    const status = task.passAt1 ? "PASS@1" : task.passWithFeedback ? `PASS@${last.attempt}` : "FAIL  ";
    const tokInfo = last.completionTokens !== null ? `, ${last.completionTokens} tok` : "";
    const thinkInfo = last.reasoningChars > 0 ? `, think ${last.reasoningChars}ch` : "";
    const timing = `${last.latencyMs}ms${last.tokensPerSec ? ` (${last.tokensPerSec} tok/s${tokInfo}${thinkInfo})` : ""}`;
    return [
        `${status}  ${task.taskId.padEnd(24)} ${timing}`,
        ...last.checks.map(({ name, passed, detail }) => `  ${passed ? "✔" : "✖"} ${name}${!passed && detail ? `: ${detail}` : ""}`),
    ];
}

export function formatReportTable(tasks: TaskReport[], maxAttempts: number): string {
    const attempts = tasks.flatMap((task) => task.attempts);
    const speeds = attempts.flatMap(({ tokensPerSec }) => tokensPerSec ?? []);
    const average = (values: number[]) => values.reduce((total, value) => total + value, 0) / values.length;
    const passed = (matches: (task: TaskReport) => boolean) => {
        const count = tasks.filter(matches).length;
        return `${count}/${tasks.length} (${Math.round((count / tasks.length) * 100)}%)`;
    };
    return [
        ...tasks.flatMap(linesOf),
        "",
        `Pass@1:     ${passed(({ passAt1 }) => passAt1)}`,
        `Pass@${maxAttempts} (fb): ${passed(({ passWithFeedback }) => passWithFeedback)}`,
        `Avg speed:  ${Math.round(average(attempts.map(({ latencyMs }) => latencyMs)))} ms/call${speeds.length > 0 ? ` · ${average(speeds).toFixed(1)} tok/s` : ""}`,
    ].join("\n");
}
