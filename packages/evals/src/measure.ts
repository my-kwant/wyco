/**
 * Runs the trials of an evaluation, one after the other, and saves each result at once. If it is cut
 * off, the same command goes on where it stopped.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { EndedEarlyError, ModelAwayError, isAnswering, resolveModel, type ChatMessage, type ModelServer } from "./client.js";

const REPOSITORY = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../..");
export const RESULTS_DIR = path.resolve(process.env.WYCO_EVAL_RESULTS ?? path.join(REPOSITORY, "packages/evals/results"));
/** What the evaluations run, as it was built. */
const MEASURED = ["packages/core", "packages/sdk", "packages/evals", "apps/daemon", "apps/mcp-server"];

/** Cut off this often in a row, a trial may be what stops the model. */
const MAX_CUT_OFF = 3;

export interface PlannedTrial<T> {
    /** Says which one it is within a run, and in the log. */
    id: string;
    start: (llm: ModelServer) => Promise<T>;
}

export interface Evaluation<T> {
    /** The files it saves begin with this. */
    name: string;
    /** What else decides on the results, besides the model, the code and which trials there are. */
    settings?: Record<string, unknown>;
    trialsOf: (run: number) => PlannedTrial<T>[];
    /** One line for the log. */
    outcomeOf: (trial: T) => string;
}

export interface MeasureOptions {
    resultsDir?: string;
    /** Results of different code don't belong together. */
    code?: string;
    /** How long to wait before looking again for a model that went away. */
    waitMs?: number;
}

interface Measurement<T> {
    model: string;
    baseUrl: string;
    code: string;
    settings: Record<string, unknown>;
    /** The ID of every trial, with its run. */
    planned: string[];
    /** Trials that ended early, though the model was there. They count for nothing and aren't repeated. */
    failures: Array<{ id: string; error: string; messages?: ChatMessage[] }>;
    trials: Array<T & { id: string }>;
}

export async function measure<T extends object>(
    { name, settings = {}, trialsOf, outcomeOf }: Evaluation<T>,
    { resultsDir = RESULTS_DIR, code = codeInUse(), waitMs = 60_000 }: MeasureOptions = {},
): Promise<Measurement<T> & { file: string }> {
    fs.mkdirSync(resultsDir, { recursive: true });
    const release = await claim(name, resultsDir);
    try {
        const baseUrl = process.env.WYCO_EVAL_BASE_URL ?? "http://127.0.0.1:8080/v1";
        const apiKey = process.env.WYCO_EVAL_API_KEY;
        const model = await resolveModel(baseUrl, process.env.WYCO_EVAL_MODEL, apiKey);
        const runs = Number(process.env.WYCO_EVAL_RUNS ?? 1);
        const all = Array.from({ length: runs }, (_, i) =>
            trialsOf(i + 1).map((trial) => ({ ...trial, id: `${i + 1} ${trial.id}` })),
        ).flat();

        const planned = all.map(({ id }) => id);
        const asked = { model, baseUrl, code, settings, planned };
        const begun = findUnfinished<T>(name, resultsDir, asked);
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        const file = begun?.file ?? path.join(resultsDir, `${name}-${stamp}.json`);
        const measured: Measurement<T> = begun?.measured ?? { ...asked, failures: [], trials: [] };
        const done = idsOf(measured);
        if (begun) {
            console.log(`Going on with ${file}, where ${done.size} of ${planned.length} are done. Delete it to start over.`);
        }

        for (const trial of all.filter(({ id }) => !done.has(id))) {
            await runTrial(trial, { baseUrl, model, apiKey }, measured, waitMs, outcomeOf);
            save(file, measured);
        }
        return { ...measured, file };
    } finally {
        release();
    }
}

/** What the log ends with. */
export function closingLines({ failures, file }: { failures: Array<{ id: string }>; file: string }): string {
    const failed = failures.length > 0 ? `${failures.length} ended early and count for nothing: ${failures.map(({ id }) => id).join(", ")}\n` : "";
    return `${failed}${file}`;
}

async function runTrial<T extends object>(
    { id, start }: PlannedTrial<T>,
    llm: ModelServer,
    { trials, failures }: Measurement<T>,
    waitMs: number,
    outcomeOf: (trial: T) => string,
): Promise<void> {
    for (let cutOff = 1; ; cutOff++) {
        try {
            const trial = await start(llm);
            trials.push({ id, ...trial });
            console.log(`${id}: ${outcomeOf(trial)}`);
            return;
        } catch (err) {
            const error = err instanceof Error ? err.message : String(err);
            if (!(err instanceof ModelAwayError) && (await isAnswering(llm))) {
                failures.push({ id, error, ...(err instanceof EndedEarlyError ? { messages: err.messages } : {}) });
                console.log(`${id}: FAILED ${error}`);
                return;
            }
            if (cutOff === MAX_CUT_OFF) {
                throw new Error(`${id} was cut off ${cutOff} times in a row. The same command goes on from there. ${error}`);
            }
            console.log(`${id}: cut off, and will be repeated once the model answers. ${error}`);
        }

        do {
            await sleep(waitMs);
        } while (!(await isAnswering(llm)));
    }
}

function idsOf({ trials, failures }: { trials: Array<{ id: string }>; failures: Array<{ id: string }> }): Set<string> {
    return new Set([...trials, ...failures].map(({ id }) => id));
}

/** The latest that asked for exactly the same and isn't done. */
function findUnfinished<T>(
    name: string,
    resultsDir: string,
    asked: Omit<Measurement<T>, "trials" | "failures">,
): { file: string; measured: Measurement<T> } | undefined {
    const files = fs.readdirSync(resultsDir).filter((file) => file.startsWith(`${name}-`) && file.endsWith(".json"));
    for (const file of files.sort().reverse().map((found) => path.join(resultsDir, found))) {
        const measured = JSON.parse(fs.readFileSync(file, "utf8")) as Measurement<T>;
        const { trials: _, failures: __, ...rest } = measured;
        // JSON has no `undefined`, so a setting without a value isn't in the file
        if (isDeepStrictEqual(rest, JSON.parse(JSON.stringify(asked)))) {
            return idsOf(measured).size < asked.planned.length ? { file, measured } : undefined;
        }
    }
    return undefined;
}

/** In one step, so that the file is whole whenever it is cut off. */
function save(file: string, measured: object): void {
    fs.writeFileSync(`${file}.part`, `${JSON.stringify(measured, null, 2)}\n`);
    fs.renameSync(`${file}.part`, file);
}

/**
 * Makes sure that only one process at a time adds to these results. The system gives the name back
 * when the process ends, however that happens. Only Linux has such names.
 */
async function claim(name: string, resultsDir: string): Promise<() => void> {
    if (process.platform !== "linux") {
        return () => {};
    }
    const server = net.createServer();
    const id = crypto.createHash("sha256").update(path.resolve(resultsDir, name)).digest("hex").slice(0, 32);
    await new Promise<void>((resolve, reject) => {
        server.once("error", (err: NodeJS.ErrnoException) =>
            reject(err.code === "EADDRINUSE" ? new Error(`An evaluation "${name}" is already running`) : err),
        );
        server.listen(`\0wyco-eval-${id}`, resolve);
    });
    server.unref();
    return () => server.close();
}

function codeInUse(): string {
    const hash = crypto.createHash("sha256");
    for (const dir of MEASURED.map((folder) => path.join(REPOSITORY, folder, "dist"))) {
        const files = fs.readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".js"));
        for (const file of files.sort()) {
            hash.update(file).update(fs.readFileSync(path.join(dir, file)));
        }
    }
    return hash.digest("hex").slice(0, 16);
}
