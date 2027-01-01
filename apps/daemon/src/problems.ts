import type { ZodError, ZodIssue } from "zod";

/** One mistake can cause hundreds of problems. All of them could be more than an agent can read. */
const MAX_PROBLEMS = 10;

export function firstOf(problems: string[]): string[] {
    const left = problems.length - MAX_PROBLEMS;
    return left > 0
        ? [...problems.slice(0, MAX_PROBLEMS), `There are ${left} more, which may come from these. Fix these first.`]
        : problems;
}

/** One line for each thing that is wrong with what was sent. */
export function inWords({ issues }: ZodError, describe: (issue: ZodIssue) => string = lineFor): string {
    return firstOf(issues.map(describe)).join("\n");
}

export function lineFor({ path, message }: ZodIssue): string {
    return path.length > 0 ? `${path.join(" > ")}: ${message}` : message;
}
