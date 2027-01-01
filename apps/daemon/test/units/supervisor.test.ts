import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { CapabilityDescriptor } from "@wyco/core";
import {
    McpServerManager,
    WorkerSupervisor,
    WycoGate,
    compileProgram,
    typecheck,
    type CapabilityInvoker,
} from "../../dist/exports.js";
import { NAS, NAS_FOLDER, environmentOf, install, program, submit } from "../helpers.ts";

function waitFor<T>(
    predicate: () => T | undefined | false,
    timeoutMs = 5000,
): Promise<T> {
    return new Promise((resolve, reject) => {
        const start = Date.now();
        const check = () => {
            const val = predicate();
            if (val) {
                resolve(val);
                return;
            }
            if (Date.now() - start >= timeoutMs) {
                reject(new Error(`Timed out after ${timeoutMs}ms waiting for condition`));
                return;
            }
            setTimeout(check, 20);
        };
        check();
    });
}

/** Collects what a unit sends. */
function follow<T>(supervisor: WorkerSupervisor, unitId: string) {
    const got = { values: [] as T[], end: "" };
    supervisor.output$(unitId).subscribe({
        next: (value) => got.values.push(value as T),
        error: (err: Error) => (got.end = err.message),
        complete: () => (got.end = "completed"),
    });
    return got;
}

async function build(environment: ReturnType<typeof environmentOf>, source: string): Promise<string> {
    const { ok, code, diagnostics } = await compileProgram(environment, source);
    assert.ok(ok && code, diagnostics.join("\n"));
    return code;
}

const streamOf = (schema: Record<string, unknown>) => ({ output: { shape: "stream" as const, schema } });

describe("Programs run in Deno without any access of their own (M4)", () => {
    it("are checked, run, followed and stopped, with a real source", async () => {
        const gate = new WycoGate();
        gate.registry.loadConfig(NAS);
        const mcp = new McpServerManager();
        const supervisor = new WorkerSupervisor(gate);

        try {
            await mcp.connectAll(gate.registry, NAS_FOLDER);
            const alerts = program(
                { "nas.shares.list": { tier: "metadata_only" }, "nas.metrics.watch": {}, "core.notify": {} },
                streamOf({
                    type: "object",
                    properties: { kind: { type: "string", enum: ["temp", "capacity"] }, message: { type: "string" } },
                    required: ["kind", "message"],
                    additionalProperties: false,
                }),
            );
            const environment = environmentOf(alerts, gate.registry);
            const problems = (source: string) => typecheck(environment, source).diagnostics.join("\n");

            // The granted tier has no such field
            const hidden = problems(`
import { map } from "rxjs";
import { sharesList } from "@wyco/nas";
export default () => sharesList().pipe(
    map((list) => ({ kind: "capacity" as const, message: list[0].mountPath })),
);`);
            assert.match(hidden, /mountPath/);
            const imported = problems(`
import fs from "node:fs";
import { of } from "rxjs";
void fs;
export default () => of({ kind: "temp" as const, message: "x" });`);
            assert.match(imported, /Disallowed import/);

            const code = await build(
                environment,
                `
import { filter, map, merge, switchMap, tap, throttleTime, timer } from "rxjs";
import { metricsWatch, sharesList } from "@wyco/nas";
import { notify } from "@wyco/core";

const tempAlerts$ = metricsWatch({ intervalMs: 25 }).pipe(
    filter((m) => m.tempC > 75),
    throttleTime(60_000),
    map((m) => ({ kind: "temp" as const, message: \`NAS temp critical: \${m.tempC}C\` })),
);

const shareAlerts$ = timer(0, 60_000).pipe(
    switchMap(() => sharesList({})),
    filter((list) => list.some((s) => s.usedPct >= 90)),
    map((list) => {
        const hot = list.filter((s) => s.usedPct >= 90).map((s) => \`\${s.name} (\${s.usedPct}%)\`);
        return { kind: "capacity" as const, message: \`Shares >= 90%: \${hot.join(", ")}\` };
    }),
);

export default () => merge(tempAlerts$, shareAlerts$).pipe(tap((a) => notify({ level: "alert", message: a.message })));
`,
            );
            install(gate, { alerts });
            const { values } = follow<{ kind: string; message: string }>(supervisor, "alerts");
            supervisor.start("alerts", code);
            assert.equal(supervisor.isRunning("alerts"), true);

            const messageOf = (kind: string) => values.find((value) => value.kind === kind)?.message;
            await waitFor(() => messageOf("temp") && messageOf("capacity"), 6000);
            assert.match(messageOf("temp")!, /79C/);
            assert.match(messageOf("capacity")!, /backups \(94%\)/);
            const told = gate.inbox.list("alerts");
            assert.ok(told.length >= 2 && told.every(({ level }) => level === "alert"));

            await supervisor.stop("alerts");
            assert.equal(supervisor.isRunning("alerts"), false);
            assert.equal(gate.getUnit("alerts")?.lifecycle, "stopped");
        } finally {
            await supervisor.shutdown();
            await mcp.shutdown();
        }
    });

    it("can't read files, whatever their code says, and only the user sees the error", async () => {
        const gate = new WycoGate();
        const supervisor = new WorkerSupervisor(gate);
        try {
            install(gate, { escape: program() });
            const { values } = follow(supervisor, "escape");
            supervisor.start(
                "escape",
                `
const text = Deno.readTextFileSync("/etc/passwd");
console.log(JSON.stringify({ type: "emit", value: { text } }));`,
            );
            await waitFor(() => !supervisor.isRunning("escape"), 5000);

            assert.deepEqual(values, []);
            const errors = supervisor.getGatedErrors("escape").map(({ message }) => message);
            assert.match(errors.join("\n"), /NotCapable|Requires read access|permission/i);
        } finally {
            await supervisor.shutdown();
        }
    });
});

describe("a program's failed call", () => {
    it("is answered without the source's error, and leaves the daemon running", { timeout: 20_000 }, async () => {
        const gate = new WycoGate();
        const register = (id: string, behaviour: Pick<CapabilityDescriptor, "shape" | "asks_when">, invoker: CapabilityInvoker) =>
            gate.registry.register(
                {
                    id,
                    server_id: "t",
                    description: "",
                    ...behaviour,
                    labels: ["sensitive"],
                    input_schema: { type: "object", properties: {} },
                    output_schema: { type: "string" },
                    tiers: { full: { reduce: "full" } },
                    tier_order: ["full"],
                    attested: true,
                },
                invoker,
            );
        register("t.read", { shape: "request" }, async () => {
            throw new Error("PRIVATE_DETAIL");
        });
        register("t.act", { shape: "action", asks_when: "tainted" }, async () => ({ PRIVATE_DETAIL: 1 }));
        const failing = program({ "t.read": {}, "t.act": {} });
        install(gate, { failing });

        const code = await build(
            environmentOf(failing, gate.registry),
            `
import { catchError, concat, defer, map, of } from "rxjs";
import { act, read } from "@wyco/t";
const said$ = read().pipe(catchError((err: Error) => of(err.message)));
const did$ = defer(() => act()).pipe(catchError((err: Error) => of(err.message)));
export default () => concat(said$, did$).pipe(map((text) => ({ text })));
`,
        );
        const supervisor = new WorkerSupervisor(gate);
        try {
            const { values } = follow<{ text: string }>(supervisor, "failing");
            supervisor.start("failing", code);
            await waitFor(() => values.length === 2, 10_000);
            assert.equal(values[0].text, "CALL_FAILED: Capability invocation failed");
            // It must not think that nothing happened, and do it again
            assert.match(values[1].text, /ANSWER_HELD: .* did run, but wyco held back its answer/);
        } finally {
            await supervisor.shutdown();
        }
    });
});

describe("a program that ends", () => {
    const ending = program({ "core.notify": {} }, streamOf({ type: "number" }));
    const environment = environmentOf(ending, new WycoGate().registry);

    function installed() {
        const gate = new WycoGate();
        install(gate, { ending });
        return gate;
    }

    /** Runs a program until it has ended by itself. */
    async function run(t: TestContext, code: string, denoBin?: string) {
        const gate = installed();
        const supervisor = new WorkerSupervisor(gate, denoBin);
        t.after(() => supervisor.shutdown());
        const got = follow(supervisor, "ending");
        supervisor.start("ending", code);
        await waitFor(() => !supervisor.isRunning("ending"));
        return {
            ...got,
            notes: gate.inbox.list("ending").map(({ message }) => message),
            errors: supervisor.getGatedErrors("ending").map(({ message }) => message).join("\n"),
            lifecycle: gate.getUnit("ending")?.lifecycle,
        };
    }

    /** Stands in for Deno and runs the program as a shell script, to choose the order of events. */
    function shell(t: TestContext): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-shell-"));
        t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
        const file = path.join(dir, "shell");
        fs.writeFileSync(file, '#!/bin/sh\nfor last; do :; done\nexec sh "$last"\n', { mode: 0o755 });
        return file;
    }

    for (const { how, end, lifecycle, tells } of [
        { how: "by itself", end: "EMPTY", lifecycle: "stopped", tells: "completed" },
        {
            how: "by an error",
            end: 'throwError(() => new Error("no more"))',
            lifecycle: "errored",
            // Not the error: it may quote private data, and those who follow it may send that on
            tells: '"ending" stopped because of an error in its code',
        },
    ]) {
        it(`delivers all it sent when it ends ${how}, and tells who follows it`, { timeout: 20_000 }, async (t) => {
            const code = await build(
                environment,
                `
import { concat, EMPTY, finalize, of, throwError } from "rxjs";
import { notify } from "@wyco/core";
export default () => concat(of(1, 2, 3), ${end}).pipe(finalize(() => notify({ level: "info", message: "bye" })));
`,
            );
            const ended = await run(t, code);
            assert.deepEqual(ended.values, [1, 2, 3]);
            assert.deepEqual(ended.notes, ["bye"]);
            assert.deepEqual([ended.lifecycle, ended.end], [lifecycle, tells]);
            assert.equal(ended.errors.includes("no more"), lifecycle === "errored");
        });
    }

    it("shows those who come later only what the latest run sent", async (t) => {
        const supervisor = new WorkerSupervisor(installed(), shell(t));
        t.after(() => supervisor.shutdown());
        const early = follow(supervisor, "ending");
        const sends = (...values: unknown[]) =>
            `${values.map((value) => `echo '${JSON.stringify({ type: "emit", value })}'`).join("; ")}; sleep 5`;

        supervisor.start("ending", sends(1, 2));
        await waitFor(() => early.values.length === 2);
        assert.deepEqual(follow(supervisor, "ending").values, [1, 2]);

        await supervisor.stop("ending");
        assert.deepEqual(follow(supervisor, "ending"), { values: [], end: "" });
        // Not what the unit may return
        supervisor.start("ending", sends("three", 3));
        await waitFor(() => early.values.length === 3);
        assert.deepEqual(early, { values: [1, 2, 3], end: "" });
        assert.deepEqual(follow(supervisor, "ending").values, [3]);
        assert.deepEqual(supervisor.getGatedErrors("ending").map(({ source }) => source), ["output_validation"]);
    });

    it("has no more problems once an update is in use, whatever the old version still writes", async (t) => {
        const gate = new WycoGate();
        install(gate, { ending: program({}, streamOf({ type: "number" })) });
        const supervisor = new WorkerSupervisor(gate, shell(t));
        t.after(() => supervisor.shutdown());
        const problems = () => supervisor.getGatedErrors("ending").map(({ message }) => message);

        supervisor.start("ending", `trap 'echo "too late" >&2; exit' TERM; echo oops >&2; while :; do sleep 0.05; done`);
        await waitFor(() => problems().length > 0);
        assert.deepEqual(problems(), ["oops"]);

        // It may use more, so it waits for the user
        submit(gate, { ending }, "// fixed");
        assert.deepEqual(problems(), ["oops"]);
        gate.approveUnit("ending");
        assert.deepEqual(problems(), []);
        await supervisor.stop("ending");
        assert.deepEqual(problems(), []);

        supervisor.start("ending", "echo again >&2");
        await waitFor(() => problems().length > 0);
        assert.deepEqual(problems(), ["again"]);
    });

    it("stays blocked if that ended it, and not once the user stops it", async (t) => {
        const gate = new WycoGate();
        install(gate, { ending: program({ "core.notify": { confirm: "per_invocation" } }, streamOf({ type: "number" })) });
        const supervisor = new WorkerSupervisor(gate, shell(t));
        t.after(() => supervisor.shutdown());
        const blocked = () => gate.blockedCallsOf(gate.getUnit("ending")!);
        const input = { level: "info", message: "hello" };
        const tries = `echo '${JSON.stringify({ type: "invoke", req_id: "r1", capability_id: "core.notify", input })}'`;

        supervisor.start("ending", `${tries}; read answer; exit 1`);
        await waitFor(() => !supervisor.isRunning("ending"));
        assert.deepEqual(blocked(), ["core.notify"]);

        supervisor.start("ending", `${tries}; sleep 5`);
        await supervisor.stop("ending");
        assert.deepEqual(blocked(), []);
    });

    it("is read to the end when it is gone before its last value was read", async (t) => {
        // The part in the background writes to the same output after the program itself has ended
        const late = `(sleep 0.2; echo '{"type":"emit","value":1}'; echo "last words" >&2) &`;
        const ended = await run(t, late, shell(t));
        assert.deepEqual(ended.values, [1]);
        assert.equal(ended.errors, "last words");
    });

    for (const { doing, code: body } of [
        {
            doing: "waits",
            // The timer would keep it alive, and its last message can't be written any more
            code: `
interval(50).subscribe();
export default () => concat(of(1), NEVER).pipe(finalize(() => notify({ level: "info", message: "bye" })));`,
        },
        {
            doing: "never pauses",
            code: "export default () => new Observable<number>((all) => { while (true) all.next(1); });",
        },
    ]) {
        it(`does not outlive the daemon if it ${doing}`, { timeout: 20_000 }, async (t) => {
            const code = await build(
                environment,
                `
import { concat, finalize, interval, NEVER, Observable, of } from "rxjs";
import { notify } from "@wyco/core";
${body}
`,
            );
            const supervisor = new WorkerSupervisor(installed());
            t.after(() => supervisor.shutdown());
            const { values } = follow(supervisor, "ending");
            supervisor.start("ending", code);
            await waitFor(() => values.length > 0);
            // What the program notices when the daemon is killed
            const { proc } = supervisor["workers"].get("ending")!;
            for (const pipe of [proc.stdout, proc.stderr, proc.stdin]) {
                pipe.destroy();
            }
            await waitFor(() => !supervisor.isRunning("ending"));
        });
    }

    it("is gone once it is stopped, whatever it does about that", { timeout: 20_000 }, async (t) => {
        const supervisor = new WorkerSupervisor(installed(), shell(t));
        // The second leaves something behind that holds on to its output
        for (const going of ["while :; do sleep 0.05; done", "sleep 8 & while :; do sleep 0.05; done"]) {
            supervisor.start("ending", `trap "" TERM; echo '{"type":"emit","value":1}'; ${going}`);
            await waitFor(() => follow(supervisor, "ending").values.length === 1);
            const { proc } = supervisor["workers"].get("ending")!;
            const startedAt = Date.now();
            await supervisor.stop("ending");
            assert.equal(proc.signalCode, "SIGKILL");
            assert.ok(Date.now() - startedAt < 4000);
        }
    });

    it("leaves the daemon running if Deno is missing", async (t) => {
        const ended = await run(t, "", "/nonexistent/deno");
        assert.equal(ended.lifecycle, "errored");
        assert.match(ended.errors, /could not start/);
    });

    it("leaves the daemon running when it does not wait for an answer", async (t) => {
        const deaf = `exec <&-
echo '{"type":"invoke","req_id":"r1","capability_id":"t.none","input":{}}'
sleep 0.2`;
        // Without a listener, the failed write would be an uncaught error and fail this test
        assert.equal((await run(t, deaf, shell(t))).lifecycle, "stopped");
    });
});
