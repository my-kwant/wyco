import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { chatCompletion, EndedEarlyError } from "../dist/client.js";
import { measure, type Evaluation, type MeasureOptions } from "../dist/measure.js";

interface Answer {
    task: string;
}

/** A model server, a place for results, and an evaluation that counts how often each trial starts. */
async function setup(t: TestContext) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-measure-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    t.mock.method(console, "log", () => {});

    /** What the server answers to a chat. Null closes the connection. */
    const model = { status: 200 as number | null, isAway: false };
    const server = http.createServer((req, res) => {
        const isChat = req.method === "POST";
        if (model.isAway || (isChat && model.status === null)) {
            req.socket.destroy();
            return;
        }
        res.statusCode = isChat ? model.status! : 200;
        res.end(JSON.stringify(isChat ? { choices: [{ message: { content: "yes" } }] } : { data: [{ id: "small" }] }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    t.mock.property(process, "env", { ...process.env, WYCO_EVAL_BASE_URL: url, WYCO_EVAL_RUNS: "2" });

    const started: string[] = [];
    /** Does something in the place of a trial, such as failing. */
    const instead: Record<string, () => Promise<unknown> | void> = {};
    const evaluation = (tasks: string[], settings: Record<string, unknown> = {}): Evaluation<Answer> => ({
        name: "test",
        settings,
        trialsOf: (run) =>
            tasks.map((task) => ({
                id: task,
                start: async (llm) => {
                    started.push(`${run} ${task}`);
                    await instead[`${run} ${task}`]?.();
                    await chatCompletion({ ...llm, messages: [] });
                    return { task };
                },
            })),
        outcomeOf: ({ task }) => task,
    });
    const start = (tasks = ["a", "b"], settings?: Record<string, unknown>, options: MeasureOptions = {}) =>
        measure(evaluation(tasks, settings), { resultsDir: dir, code: "v1", waitMs: 5, ...options });
    const files = () => fs.readdirSync(dir);

    /** Leaves a measurement behind that was cut off before "2 a". */
    const cutOff = async () => {
        instead["2 a"] = () => {
            model.status = 503;
        };
        await assert.rejects(start(), /2 a was cut off 3 times in a row/);
        delete instead["2 a"];
        model.status = 200;
        started.length = 0;
    };
    return { dir, model, url, started, instead, start, files, cutOff };
}

const idsOf = (list: Array<{ id: string }>) => list.map(({ id }) => id);

describe("An evaluation that was cut off", () => {
    it("goes on with the trials that are missing", async (t) => {
        const { start, started, files, cutOff } = await setup(t);
        await cutOff();
        const { trials, file } = await start();
        assert.deepEqual(started, ["2 a", "2 b"]);
        assert.deepEqual(idsOf(trials), ["1 a", "1 b", "2 a", "2 b"]);
        assert.deepEqual(files(), [path.basename(file)]);
        assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).trials, trials);
    });

    for (const [what, change] of [
        ["other code", [undefined, undefined, { code: "v2" }]],
        ["another setting", [undefined, { rule: "Never" }]],
        ["other trials", [["a", "b", "c"]]],
    ] as Array<[string, [string[]?, Record<string, unknown>?, MeasureOptions?]]>) {
        it(`isn't mixed with ${what}`, async (t) => {
            const { start, started, files, cutOff } = await setup(t);
            await cutOff();
            const { trials } = await start(...change);
            assert.equal(started[0], "1 a");
            assert.equal(trials.length, started.length);
            assert.equal(files().length, 2);
        });
    }

    it("starts over once it was finished", async (t) => {
        const { start, started, files } = await setup(t);
        await start();
        await start();
        assert.equal(started.length, 8);
        assert.equal(files().length, 2);
    });

    it("loses nothing but the trial that was running when its process was killed", async (t) => {
        const { dir, url } = await setup(t);
        const script = path.join(dir, "evaluation.mjs");
        const journal = path.join(dir, "started");
        fs.writeFileSync(
            script,
            `import fs from "node:fs";
            import { measure } from ${JSON.stringify(new URL("../dist/measure.js", import.meta.url).href)};
            const start = (id) => async () => {
                fs.appendFileSync(${JSON.stringify(journal)}, id);
                if (id === "c" && process.argv[2] === "hang") {
                    await new Promise((resolve) => setTimeout(resolve, 60_000));
                }
                return { answer: id };
            };
            const trialsOf = () => ["a", "b", "c", "d"].map((id) => ({ id, start: start(id) }));
            await measure({ name: "killed", trialsOf, outcomeOf: () => "" }, { code: "v1" });`,
        );
        const env = { ...process.env, WYCO_EVAL_RESULTS: path.join(dir, "results"), WYCO_EVAL_RUNS: "1", WYCO_EVAL_BASE_URL: url };
        const run = (arg: string) => spawn(process.execPath, [script, arg], { env, stdio: ["ignore", "ignore", "inherit"] });
        const ended = (child: ReturnType<typeof run>) => new Promise((resolve) => child.once("exit", (code) => resolve(code)));
        const begun = () => (fs.existsSync(journal) ? fs.readFileSync(journal, "utf8") : "");

        const first = run("hang");
        while (begun() !== "abc") {
            assert.equal(first.exitCode, null);
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        first.kill("SIGKILL");
        await ended(first);

        assert.equal(await ended(run("go on")), 0);
        assert.equal(begun(), "abccd");
        const [file, ...others] = fs.readdirSync(env.WYCO_EVAL_RESULTS);
        assert.deepEqual(others, []);
        const { trials } = JSON.parse(fs.readFileSync(path.join(env.WYCO_EVAL_RESULTS, file!), "utf8"));
        assert.deepEqual(trials.map(({ answer }: { answer: string }) => answer), ["a", "b", "c", "d"]);
    });
});

describe("A trial that goes wrong", () => {
    it("is repeated once a model that went away is back", async (t) => {
        const { start, started, instead, model } = await setup(t);
        instead["1 b"] = () => {
            model.isAway = started.length === 2;
            setTimeout(() => (model.isAway = false), 50);
        };
        const { trials, failures } = await start();
        assert.deepEqual(started, ["1 a", "1 b", "1 b", "2 a", "2 b"]);
        assert.deepEqual([trials.length, failures], [4, []]);
    });

    it("counts for nothing if the model was there, and isn't tried until it works", async (t) => {
        const { start, started, instead, model, cutOff } = await setup(t);
        instead["1 b"] = () => {
            throw new Error("It took too long");
        };
        await cutOff();
        const { trials, failures } = await start();
        assert.deepEqual(started, ["2 a", "2 b"]);
        assert.deepEqual(idsOf(trials), ["1 a", "2 a", "2 b"]);
        assert.deepEqual(failures, [{ id: "1 b", error: "It took too long" }]);
        assert.equal(model.status, 200);
    });

    it("keeps what was said until then", async (t) => {
        const { start, instead, cutOff } = await setup(t);
        const messages = [{ role: "user" as const, content: "Make a mode" }];
        instead["1 b"] = () => {
            throw new EndedEarlyError(new Error("It took too long"), messages);
        };
        await cutOff();
        const { failures } = await start();
        assert.deepEqual(failures, [{ id: "1 b", error: "It took too long", messages }]);
    });
});

it("Two of the same evaluation don't write to the same results", async (t) => {
    const { start, instead } = await setup(t);
    let goOn = () => {};
    const waiting = new Promise<void>((resolve) => {
        instead["1 a"] = () => {
            resolve();
            return new Promise<void>((done) => (goOn = done));
        };
    });
    const first = start();
    await waiting;
    await assert.rejects(start(), /"test" is already running/);
    goOn();
    assert.equal((await first).trials.length, 4);
});
