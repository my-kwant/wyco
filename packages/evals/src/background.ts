/**
 * Runs an evaluation as a service of the user, so that it goes on after the terminal, or the agent
 * that started it, is gone.
 *
 *   WYCO_EVAL_RUNS=5 pnpm --filter @wyco/evals eval:background privacy
 *
 * All WYCO_ variables go along. It needs systemd.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { RESULTS_DIR } from "./measure.js";

const EVALUATIONS: Record<string, string> = {
    authoring: "cli.js",
    views: "view-libraries.js",
    manifests: "manifests/run.js",
    "manifest-checks": "manifests/checks.js",
    edits: "edits/run.js",
    privacy: "privacy/run.js",
    light: "light/run.js",
};

/** Long enough to notice that a setting is wrong, or that no model answers. */
const WATCHED_MS = 5_000;

function run(command: string, args: string[]): { status: number | null; output: string } {
    const { status, stdout, stderr, error } = spawnSync(command, args, { encoding: "utf8" });
    if (error) {
        throw new Error(`${command} can't be started, and running in the background needs systemd: ${error.message}`);
    }
    return { status, output: `${stdout}${stderr}`.trim() };
}

const isRunning = (service: string) => run("systemctl", ["--user", "is-active", "--quiet", service]).status === 0;

async function main() {
    const [name = "", ...args] = process.argv.slice(2);
    if (!Object.hasOwn(EVALUATIONS, name)) {
        throw new Error(`Say which one: ${Object.keys(EVALUATIONS).join(", ")}`);
    }
    const service = `wyco-eval-${name}`;
    const log = path.join(RESULTS_DIR, `${name}.log`);
    const hints = `Follow it: tail -f ${log}\nStop it:   systemctl --user stop ${service}`;
    if (isRunning(service)) {
        throw new Error(`${name} is already running in the background.\n${hints}`);
    }

    fs.mkdirSync(RESULTS_DIR, { recursive: true });
    const dist = path.dirname(fileURLToPath(import.meta.url));
    // Only the names, since anyone on this computer can read the arguments of a process
    const variables = Object.keys(process.env).filter((variable) => variable === "PATH" || variable.startsWith("WYCO_"));
    const { status, output } = run("systemd-run", [
        "--user",
        "--collect",
        `--unit=${service}`,
        `--working-directory=${path.dirname(dist)}`,
        `--property=StandardOutput=truncate:${log}`,
        "--property=StandardError=inherit",
        ...variables.map((variable) => `--setenv=${variable}`),
        process.execPath,
        path.join(dist, EVALUATIONS[name]),
        ...args,
    ]);
    if (status !== 0) {
        throw new Error(output);
    }

    for (let waited = 0; waited < WATCHED_MS; waited += 250) {
        await sleep(250);
        if (!isRunning(service)) {
            throw new Error(`${name} ended at once:\n${fs.readFileSync(log, "utf8").trim()}`);
        }
    }
    console.log(`${name} runs in the background as ${service}.\n${hints}\nIf it is cut off, the same command goes on where it stopped.`);
}

main().catch((err: Error) => {
    console.error(err.message);
    process.exit(1);
});
