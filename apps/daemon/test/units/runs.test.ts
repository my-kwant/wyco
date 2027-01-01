import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { CapabilityDescriptor, UnitManifest } from "@wyco/core";
import {
    ProgramRunner,
    SubmissionQueue,
    WorkerSupervisor,
    WycoGate,
    type CapabilityInvoker,
} from "../../dist/exports.js";
import { install, program, sendCode, TEXT, view, type Units } from "../helpers.ts";

const AGENT = { actor: "agent", actor_id: "claude" } as const;
const NUMBER = { type: "object", properties: { n: { type: "integer" } }, required: ["n"], additionalProperties: false };
const once = { shape: "request", schema: NUMBER } as const;
const stream = { shape: "stream", schema: NUMBER } as const;

async function until(isDone: () => unknown, what = "condition"): Promise<void> {
    for (const start = Date.now(); !(await isDone()); await new Promise((resolve) => setTimeout(resolve, 10))) {
        assert.ok(Date.now() - start < 8000, `Timed out waiting for ${what}`);
    }
}

/** wyco with real programs, and a view that uses all of them. */
async function setup(t: TestContext, programs: Record<string, { manifest: UnitManifest; source: string }>, denoBin?: string) {
    const gate = new WycoGate();
    const sent: unknown[] = [];
    const offer = (id: string, over: Partial<CapabilityDescriptor>, invoker: CapabilityInvoker) =>
        gate.registry.register(
            {
                id,
                server_id: "web",
                description: id,
                shape: "request",
                labels: [],
                input_schema: NUMBER,
                output_schema: { type: "string" },
                tiers: { full: { reduce: "full" } },
                tier_order: ["full"],
                attested: true,
                ...over,
            },
            invoker,
        );
    offer("web.bank", { labels: ["sensitive"], input_schema: { type: "object" } }, async () => "PRIVATE");
    offer("web.send", { labels: ["external"] }, async (input) => {
        sent.push(input);
        return "sent";
    });

    const supervisor = new WorkerSupervisor(gate, denoBin);
    const runner = new ProgramRunner(gate, supervisor, 0);
    t.after(() => supervisor.shutdown());

    const queue = new SubmissionQueue(gate);
    const send = async (units: Units, sources: Record<string, string>) => {
        gate.planUnits({ units });
        const code = Object.fromEntries(Object.entries(sources).map(([id, source]) => [id, { source }]));
        return (await sendCode(queue, AGENT, code)).response;
    };
    const entries = Object.entries(programs);
    const response = await send(
        Object.fromEntries(entries.map(([id, { manifest }]) => [id, manifest])),
        Object.fromEntries(entries.map(([id, { source }]) => [id, source])),
    );
    assert.ok(response.ok, JSON.stringify(response));
    for (const [id] of entries) {
        if (gate.getUnit(id)!.waiting) {
            gate.approveUnit(id);
        }
    }
    const uses = Object.fromEntries(entries.map(([id]) => [id, {}]));
    install(gate, { board: view({ ...uses, "web.bank": {} }) });

    /** What a view gets when it uses a unit. */
    const call = (capabilityId: string, input: unknown = {}, sessionId = gate.calls.openSession("board").id) => {
        const got = { values: [] as unknown[], end: "" };
        const res = gate.calls.callAsUnit({ sessionId, capabilityId, input });
        assert.ok(res.status === "ok", JSON.stringify(res));
        const listening = res.signal$.subscribe({
            next: ({ value }) => got.values.push(value),
            error: (err: Error & { code?: string }) => (got.end = `${err.code}: ${err.message}`),
            complete: () => (got.end ||= "completed"),
        });
        return { ...got, got, sessionId, leave: () => listening.unsubscribe() };
    };
    return { gate, supervisor, runner, send, call, sent };
}

/** Counts up from its input. */
const COUNTER = {
    manifest: program({}, { input: NUMBER, output: stream }),
    source: `
import { interval, map, startWith } from "rxjs";
export default ({ n }: Input) => interval(20).pipe(startWith(-1), map((i) => ({ n: n + i + 1 })));`,
};

describe("A unit with an input", () => {
    it("has a run for each caller, which ends with that caller", { timeout: 30_000 }, async (t) => {
        const { gate, supervisor, call } = await setup(t, { counter: COUNTER });
        const [one, two] = [call("counter", { n: 10 }), call("counter", { n: 500 })];
        await until(() => one.got.values.length > 2 && two.got.values.length > 2);
        const isFrom = (low: number, high: number) => (value: unknown) =>
            (value as { n: number }).n >= low && (value as { n: number }).n < high;
        assert.deepEqual([one.got.values[0], two.got.values[0]], [{ n: 10 }, { n: 500 }]);
        assert.ok(one.got.values.every(isFrom(10, 500)) && two.got.values.every(isFrom(500, 1000)));

        one.leave();
        const seen = two.got.values.length;
        await until(() => two.got.values.length > seen + 2);
        assert.equal(supervisor.hasRuns("counter"), true);
        // As when the user closes the view
        gate.calls.endSession(two.sessionId);
        await until(() => !supervisor.hasRuns("counter"), "both to stop");
        assert.equal(two.got.end, "completed");
    });

    it("starts again with the same input when it is updated", { timeout: 30_000 }, async (t) => {
        const { gate, supervisor, send, call } = await setup(t, { counter: COUNTER });
        const { got } = call("counter", { n: 10 });
        await until(() => got.values.length > 0);
        const { units } = await send(
            { counter: COUNTER.manifest },
            { counter: `import { concat, NEVER, of } from "rxjs"; export default ({ n }: Input) => concat(of({ n: -n }), NEVER);` },
        );
        assert.equal(units.counter!.update, "active");
        await until(() => (got.values.at(-1) as { n: number }).n === -10);
        assert.deepEqual([got.end, gate.getUnit("counter")!.active!.number], ["", 2]);
        assert.equal(supervisor.hasRuns("counter"), true);
    });

    it("takes only what its manifest says, and its users are checked against that", { timeout: 30_000 }, async (t) => {
        const { gate, send, call } = await setup(t, { counter: COUNTER });
        assert.throws(() => call("counter", { n: "ten" }), /INVALID_INPUT/);
        const using = (input: string) => `
import { useEffect } from "react";
import { counter } from "@wyco/units";
export default function View() {
    useEffect(() => { const following = counter(${input}).subscribe(); return () => following.unsubscribe(); }, []);
    return <p>Shown</p>;
}`;
        const units = { board: view({ counter: {}, "web.bank": {} }) };
        const refused = await send(units, { board: using(`{ n: "ten" }`) });
        assert.match(JSON.stringify(refused.diagnostics), /'string' is not assignable to type 'number'/);
        assert.equal((await send(units, { board: using("{ n: 10 }") })).ok, true);

        // It takes something else now, which the view doesn't give it
        const change = { counter: program({}, { input: TEXT, output: stream }) };
        const source = `import { of } from "rxjs"; export default (_: Input) => of({ n: 1 });`;
        assert.match(JSON.stringify((await send(change, { counter: source })).diagnostics), /no longer fits/);
        assert.ok(gate.calls.openSession("board"));
    });

    it("can't be switched on, and stops if it was before it took one", { timeout: 30_000 }, async (t) => {
        const before = { manifest: program({}, { output: stream }), source: `import { NEVER } from "rxjs"; export default () => NEVER;` };
        const { gate, supervisor, runner, send } = await setup(t, { counter: before });
        await runner.switchOn("counter");
        await send({ counter: COUNTER.manifest, board: view() }, {
            counter: COUNTER.source,
            board: "export default function View() { return <p>Shown</p>; }",
        });
        if (gate.getUnit("counter")!.waiting) {
            gate.approveUnit("counter");
        }
        await until(() => !supervisor.hasRuns("counter"));
        assert.equal(runner.isSwitchedOn("counter"), false);
        await assert.rejects(runner.switchOn("counter"), /only runs when something uses it/);
    });

    it("ends at a limit, so that a faulty view can't fill the computer", { timeout: 30_000 }, async (t) => {
        // A script in place of Deno, so that it takes little to start this many
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-runs-"));
        t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
        const waits = path.join(dir, "waits");
        fs.writeFileSync(waits, "#!/bin/sh\nexec sleep 20\n", { mode: 0o755 });

        const { gate, call } = await setup(t, { counter: COUNTER }, waits);
        const faulty = gate.calls.openSession("board").id;
        const calls = Array.from({ length: 21 }, () => call("counter", { n: 1 }, faulty));
        await until(() => calls.at(-1)!.got.end);
        assert.match(calls.at(-1)!.got.end, /^TOO_MANY_RUNS: "board" has 20 units running at once/);
        assert.ok(calls.slice(0, 20).every(({ got }) => got.end === ""));

        const other = call("counter", { n: 1 });
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.equal(other.got.end, "");
        calls[0]!.leave();
        await until(() => {
            const next = call("counter", { n: 1 }, faulty);
            return new Promise((resolve) => setTimeout(() => resolve(next.got.end === ""), 50));
        });
    });
});

describe("A unit that gives one answer", () => {
    it("runs once for each call, and is gone after it", { timeout: 30_000 }, async (t) => {
        const { gate, supervisor, call } = await setup(t, {
            twice: {
                manifest: program({}, { input: NUMBER, output: once }),
                source: `import { of } from "rxjs"; export default ({ n }: Input) => of({ n: 2 * n }, { n: 0 });`,
            },
        });
        const calls = [1, 2, 3].map((n) => call("twice", { n }));
        await until(() => calls.every(({ got }) => got.end));
        assert.deepEqual(
            calls.map(({ got }) => [got.values, got.end]),
            [2, 4, 6].map((n) => [[{ n }], "completed"]),
        );
        const sessionId = gate.calls.openSession("board").id;
        const result = await gate.calls.invokeAsUnit({ sessionId, capabilityId: "twice", input: { n: 21 } });
        assert.deepEqual(result.signal?.value, { n: 42 });
        await until(() => !supervisor.hasRuns("twice"));
    });

    for (const { how, source, says } of [
        {
            how: "fails",
            source: `import { throwError } from "rxjs"; export default (_: Input) => throwError(() => new Error("PRIVATE"));`,
            says: 'UNIT_FAILED: "twice" stopped because of an error in its code',
        },
        {
            how: "ends without one",
            source: `import { EMPTY } from "rxjs"; export default (_: Input) => EMPTY;`,
            says: 'UNIT_FAILED: "twice" ended without an answer',
        },
    ]) {
        it(`tells its caller if it ${how}, in wyco's own words`, { timeout: 30_000 }, async (t) => {
            const { call } = await setup(t, {
                twice: { manifest: program({}, { input: NUMBER, output: once }), source },
            });
            const { got } = call("twice", { n: 1 });
            await until(() => got.end);
            assert.deepEqual(got, { values: [], end: says });
        });
    }

    it("fails if it is updated before that, and doesn't do its work twice", { timeout: 30_000 }, async (t) => {
        const manifest = program({ "web.send": {} }, { input: NUMBER, output: once });
        const working = `
import { from, NEVER, switchMap } from "rxjs";
import { send } from "@wyco/web";
export default ({ n }: Input) => send({ n }).pipe(switchMap(() => NEVER));`;
        const { gate, supervisor, call, sent, send } = await setup(t, { twice: { manifest, source: working } });
        install(gate, { open: view({ twice: {} }) });
        const { got } = call("twice", { n: 1 }, gate.calls.openSession("open").id);
        await until(() => sent.length > 0);
        await send({ twice: manifest }, { twice: `${working}\n// two` });
        await until(() => got.end);
        assert.deepEqual([got.end, sent], ['UNIT_FAILED: "twice" was updated before it answered', [{ n: 1 }]]);
        await until(() => !supervisor.hasRuns("twice"));
    });
});

describe("An agent that calls a unit", () => {
    const CLOCK = {
        manifest: program({}, { output: stream }),
        source: `import { concat, NEVER, of } from "rxjs"; export default () => concat(of({ n: 1 }, { n: 2 }), NEVER);`,
    };
    const FAILS = `import { throwError } from "rxjs"; export default (_: Input) => throwError(() => new Error("PRIVATE"));`;
    const callOf = (gate: WycoGate) => (capabilityId: string, input: unknown = {}) =>
        gate.calls.invokeAsAgent({ capabilityId, input, channel: "agent", purpose: "" });

    it("gets one value, and leaves nothing running", { timeout: 30_000 }, async (t) => {
        const { gate, supervisor } = await setup(t, { counter: COUNTER, clock: CLOCK });
        const call = callOf(gate);
        assert.deepEqual((await call("counter", { n: 10 })).signal?.value, { n: 10 });
        assert.equal((await call("clock")).status, "ok");
        await until(() => !supervisor.hasRuns("counter") && !supervisor.hasRuns("clock"), "both to stop");
    });

    it("hears in wyco's own words that one failed", { timeout: 30_000 }, async (t) => {
        const { gate } = await setup(t, {
            twice: { manifest: program({}, { input: NUMBER, output: once }), source: FAILS },
        });
        const { code, message } = await callOf(gate)("twice", { n: 1 });
        assert.deepEqual([code, message], ["UNIT_FAILED", '"twice" stopped because of an error in its code']);
    });

    it("can't tell from one unit how many runs another has", { timeout: 30_000 }, async (t) => {
        // Or the test would only end once wyco has given up on the calls
        t.mock.timers.enable({ apis: ["setInterval"] });
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-runs-"));
        t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
        const waits = path.join(dir, "waits");
        fs.writeFileSync(waits, "#!/bin/sh\nexec sleep 20\n", { mode: 0o755 });
        const reads = program({ "web.bank": {} }, { input: NUMBER, output: stream });
        const { gate, supervisor } = await setup(t, { counter: COUNTER, saldo: { ...COUNTER, manifest: reads } }, waits);

        const call = callOf(gate);
        for (let i = 0; i < 21; i++) {
            // The last one can't run, and that isn't said either
            assert.equal((await call("saldo", { n: 1 })).status, "awaiting_approval");
        }
        await until(() => gate.calls.listShellErrors().length > 0);
        assert.match(gate.calls.listShellErrors()[0]!.message, /^The agent has 20 units running at once/);
        void call("counter", { n: 1 });
        await until(() => supervisor.hasRuns("counter"));
    });
});

describe("A run that has to ask the user", () => {
    const SENDER = {
        manifest: program({ "web.send": {} }, { input: NUMBER, output: once }),
        source: `
import { catchError, map, of, timeout } from "rxjs";
import { send } from "@wyco/web";
export default ({ n }: Input) => send({ n }).pipe(
    timeout(n === 0 ? 300 : 20_000),
    map(() => ({ n })),
    catchError((err) => of({ n: String(err).includes("USER_DENIED") ? -1 : -2 })),
);`,
    };

    it("waits for them, and goes on with what they say", { timeout: 30_000 }, async (t) => {
        const { gate, call, sent } = await setup(t, { sender: SENDER });
        for (const [n, decision] of [[1, "approve"], [2, "decline"]] as const) {
            const { got } = call("sender", { n });
            await until(() => gate.approvals.list().length > 0, "the question");
            const [question] = gate.approvals.list();
            assert.deepEqual([question!.view_id, question!.actor_id, question!.input], ["board", "sender", { n }]);
            assert.deepEqual(sent, n === 1 ? [] : [{ n: 1 }]);
            await gate.decideRequest(question!.id, "confirmation", decision);
            await until(() => got.end);
            assert.deepEqual(got.values, [{ n: decision === "approve" ? 1 : -1 }]);
        }
        assert.deepEqual(sent, [{ n: 1 }]);
        const said = gate.audit.list().flatMap(({ actor, action, outcome }) =>
            action.endsWith(":web.send") ? [`${actor} ${action} ${outcome}`] : [],
        );
        // Their answer is on record before the call
        assert.deepEqual(said, [
            "user confirm:web.send granted",
            "unit invoke:web.send granted",
            "user confirm:web.send denied",
        ]);
    });

    it("takes the question back if the program or its view stops waiting", { timeout: 30_000 }, async (t) => {
        const { gate, call, sent } = await setup(t, { sender: SENDER });
        const { got } = call("sender", { n: 0 });
        await until(() => gate.approvals.list().length === 1, "the question");
        await until(() => got.end);
        assert.deepEqual([got.values, gate.approvals.list()], [[{ n: -2 }], []]);

        const { sessionId } = call("sender", { n: 5 });
        await until(() => gate.approvals.list().length === 1, "the second question");
        gate.calls.endSession(sessionId);
        assert.deepEqual([gate.approvals.list(), sent], [[], []]);
    });
});

describe("A program with a part that the user can turn off", () => {
    it("finds undefined in its place, and runs again with each choice", { timeout: 30_000 }, async (t) => {
        const uses = { "web.bank": { optional: true } };
        const feed = {
            manifest: program(uses, { output: { shape: "stream", schema: TEXT } }),
            source: `
import { concat, map, NEVER, of } from "rxjs";
import { bank } from "@wyco/web";
export default () => concat(bank ? bank({}).pipe(map((text) => ({ text }))) : of({ text: "without" }), NEVER);`,
        };
        const { gate, call } = await setup(t, { feed });
        const { values } = call("feed").got;
        await until(() => values.length === 1, "the whole program");
        gate.setTurnedOff("feed", ["web.bank"]);
        await until(() => values.length === 2, "the program without it");
        gate.setTurnedOff("feed", []);
        await until(() => values.length === 3, "the whole program again");
        assert.deepEqual(values, [{ text: "PRIVATE" }, { text: "without" }, { text: "PRIVATE" }]);
    });
});
