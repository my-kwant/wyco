import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { Signal } from "@wyco/core";
import {
    McpServerManager,
    WorkerSupervisor,
    WycoGate,
    compileAndBundleWatcher,
    parseWycoYaml,
    typecheckWatcher,
    type CapabilityInvoker,
} from "../../dist/exports.js";
import { environmentOf, submitStub } from "../helpers.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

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

describe("M4 End-to-End: AppCompiler + Deno --deny-all WorkerSupervisor + Mock NAS", () => {
    it("typechecks, rejects tier/import violations, runs real NAS watcher in Deno --deny-all, validates emissions, and honors kill-switch", async () => {
        const gate = new WycoGate();
        gate.registry.loadConfig(
            parseWycoYaml(`
servers:
  nas:
    command: ["node", "examples/mock-nas/dist/index.js"]
`),
        );

        const mcp = new McpServerManager();
        const supervisor = new WorkerSupervisor(gate);

        try {
            await mcp.connectAll(gate.registry, REPO_ROOT);
            const plan = gate.planApp({
                id: "app_nas_watcher_e2e",
                name: "Home NAS Watcher E2E",
                version: "1.0.0",
                purpose: "Alert on NAS temp > 75°C or share >= 90%",
                capabilities: [
                    { id: "nas.shares.list", tier: "metadata_only", used_by: ["watcher"] },
                    { id: "nas.metrics.watch", tier: "full", used_by: ["watcher"] },
                ],
                components: {
                    watcher: {
                        entry: "watcher.ts",
                        runtime: "deno_worker",
                        output_schema: {
                            type: "object",
                            properties: {
                                kind: { type: "string", enum: ["temp", "capacity"] },
                                message: { type: "string" },
                            },
                            required: ["kind", "message"],
                            additionalProperties: false,
                        },
                    },
                },
            });

            const environment = environmentOf(plan.manifest, "watcher", gate.registry);

            // 1. Compile-time checks catch stripped field (`mountPath`) and disallowed imports
            const badTierCheck = typecheckWatcher(
                environment,
                `
import { map } from "rxjs";
import { sharesList } from "@wyco/nas";
export default sharesList().pipe(
    map((list) => ({ kind: "capacity" as const, message: list[0].mountPath })),
);
`,
            );
            assert.equal(badTierCheck.ok, false);
            assert.ok(badTierCheck.diagnostics.some((d) => d.includes("mountPath")));

            const badImportCheck = typecheckWatcher(
                environment,
                `
import fs from "node:fs";
import { of } from "rxjs";
void fs;
export default of({ kind: "temp" as const, message: "x" });
`,
            );
            assert.equal(badImportCheck.ok, false);
            assert.ok(badImportCheck.diagnostics.some((d) => d.includes("Disallowed import")));

            // 2. Compile & bundle valid vanilla RxJS NAS watcher
            const validWatcherSource = `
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

export default merge(tempAlerts$, shareAlerts$).pipe(
    tap((a) => notify("alert", a.message)),
);
`;

            const compiled = await compileAndBundleWatcher(
                environment,
                validWatcherSource,
            );
            assert.equal(compiled.ok, true, compiled.diagnostics.join("\n"));
            assert.ok(compiled.code && compiled.code.length > 0);

            submitStub(gate, "app_nas_watcher_e2e");
            gate.approveApp("app_nas_watcher_e2e");

            const emissions: Signal<unknown>[] = [];
            const unsub = supervisor.subscribeStream("app_nas_watcher_e2e", "watcher", (sig) => {
                emissions.push(sig);
            });

            // 3. Spawn real `deno run --deny-all --no-remote --no-npm` worker!
            supervisor.startWatcher("app_nas_watcher_e2e", compiled.code!);
            assert.equal(supervisor.isRunning("app_nas_watcher_e2e"), true);

            // Wait for BOTH a capacity alert (backups 94%) AND a temp alert (79°C)
            await waitFor(() => {
                const kinds = new Set(
                    emissions.map((e) => (e.value as { kind?: string }).kind),
                );
                return kinds.has("temp") && kinds.has("capacity");
            }, 6000);

            unsub();

            const tempSig = emissions.find((e) => (e.value as { kind: string }).kind === "temp")!;
            const capSig = emissions.find(
                (e) => (e.value as { kind: string }).kind === "capacity",
            )!;
            assert.match((tempSig.value as { message: string }).message, /79C/);
            assert.match((capSig.value as { message: string }).message, /backups \(94%\)/);
            // Daemon authoritatively stamped sensitive provenance onto emitted Signal<O>
            assert.ok(tempSig.sources.some((s) => s.capability_id === "nas.metrics.watch"));
            assert.ok(tempSig.sources.some((s) => s.labels.includes("sensitive")));

            // Notifications delivered to Trusted Shell bus
            const notifs = supervisor.getNotifications("app_nas_watcher_e2e");
            assert.ok(notifs.length >= 2);
            assert.ok(notifs.every((n) => n.level === "alert"));

            // 4. Kill-switch cleanly stops Deno worker
            await supervisor.stopWatcher("app_nas_watcher_e2e");
            assert.equal(supervisor.isRunning("app_nas_watcher_e2e"), false);
            assert.equal(gate.getApp("app_nas_watcher_e2e")?.lifecycle, "stopped");
        } finally {
            await supervisor.shutdown();
            await mcp.shutdown();
        }
    });

    it("blocks filesystem escape via Deno --deny-all and captures error in gated stderr", async () => {
        const gate = new WycoGate();
        const supervisor = new WorkerSupervisor(gate);

        try {
            gate.planApp({
                id: "app_escape_test",
                name: "Escape Test",
                version: "1.0.0",
                purpose: "Verify --deny-all blocks fs reads",
                capabilities: [],
                components: {
                    watcher: {
                        entry: "watcher.ts",
                        runtime: "deno_worker",
                        output_schema: {
                            type: "object",
                            properties: { data: { type: "string" } },
                            required: ["data"],
                            additionalProperties: false,
                        },
                    },
                },
            });
            submitStub(gate, "app_escape_test");
            gate.approveApp("app_escape_test");

            // Malicious JS attempting to read /etc/passwd inside Deno --deny-all
            const maliciousBundle = `
const secret = Deno.readTextFileSync("/etc/passwd");
console.log(JSON.stringify({ type: "emit", value: { data: secret } }));
`;
            supervisor.startWatcher("app_escape_test", maliciousBundle);

            await waitFor(() => !supervisor.isRunning("app_escape_test"), 5000);

            assert.equal(supervisor.getRecentEmissions("app_escape_test").length, 0);
            const errs = supervisor.getGatedErrors("app_escape_test");
            assert.ok(errs.length > 0);
            assert.ok(
                errs.some((e) => /NotCapable|Requires read access|permission/i.test(e.message)),
                `Expected Deno permission error, got: ${JSON.stringify(errs)}`,
            );
        } finally {
            await supervisor.shutdown();
        }
    });
});

describe("a program's failed call", () => {
    it("is answered without the source's error, and leaves the daemon running", { timeout: 20_000 }, async () => {
        const gate = new WycoGate();
        const register = (id: string, effect: "none" | "mutating", invoker: CapabilityInvoker) =>
            gate.registry.register(
                {
                    id,
                    server_id: "t",
                    description: "",
                    shape: "request",
                    labels: ["sensitive"],
                    effect,
                    input_schema: { type: "object", properties: {} },
                    output_schema: { type: "string" },
                    tiers: { full: { reduce: "full" } },
                    tier_order: ["full"],
                    attested: true,
                },
                invoker,
            );
        register("t.read", "none", async () => {
            throw new Error("PRIVATE_DETAIL");
        });
        register("t.act", "mutating", async () => ({ PRIVATE_DETAIL: 1 }));
        const { manifest } = gate.planApp({
            id: "app_failing",
            name: "Failing",
            version: "1.0.0",
            purpose: "Test a failed call",
            capabilities: ["t.read", "t.act"].map((id) => ({ id, tier: "full", used_by: ["watcher"] })),
            components: {
                watcher: {
                    entry: "watcher.ts",
                    runtime: "deno_worker",
                    output_schema: {
                        type: "object",
                        properties: { said: { type: "string" } },
                        required: ["said"],
                        additionalProperties: false,
                    },
                },
            },
        });
        submitStub(gate, "app_failing");
        gate.approveApp("app_failing");

        const source = `
import { catchError, concat, defer, map, of } from "rxjs";
import { act, read } from "@wyco/t";
const said$ = read().pipe(catchError((err: Error) => of(err.message)));
const did$ = defer(() => act()).pipe(catchError((err: Error) => of(err.message)));
export default concat(said$, did$).pipe(map((said) => ({ said })));
`;
        const { ok, code, diagnostics } = await compileAndBundleWatcher(
            environmentOf(manifest, "watcher", gate.registry),
            source,
        );
        assert.ok(ok && code, diagnostics.join("\n"));

        const supervisor = new WorkerSupervisor(gate);
        try {
            supervisor.startWatcher("app_failing", code);
            const [read, act] = await waitFor(() => {
                const said = supervisor.getRecentEmissions("app_failing");
                return said.length === 2 ? said : undefined;
            }, 10_000);
            assert.deepEqual(read.value, { said: "CALL_FAILED: Capability invocation failed" });
            // It must not think that nothing happened, and do it again
            assert.match(JSON.stringify(act.value), /ANSWER_HELD: .* did run, but wyco held back its answer/);
        } finally {
            await supervisor.shutdown();
        }
    });
});

describe("a program that ends", () => {
    const APP_ID = "app_ending";

    function install() {
        const gate = new WycoGate();
        const { manifest } = gate.planApp({
            id: APP_ID,
            name: "Ending",
            version: "1.0.0",
            purpose: "Test how a program ends",
            capabilities: [],
            components: {
                watcher: {
                    entry: "watcher.ts",
                    runtime: "deno_worker",
                    output_schema: { type: "number" },
                },
            },
        });
        submitStub(gate, APP_ID);
        gate.approveApp(APP_ID);
        return { gate, environment: environmentOf(manifest, "watcher", gate.registry) };
    }

    /** Runs a program until it has ended by itself. */
    async function run(t: TestContext, gate: WycoGate, code: string, denoBin?: string) {
        const supervisor = new WorkerSupervisor(gate, denoBin);
        t.after(() => supervisor.shutdown());
        supervisor.startWatcher(APP_ID, code);
        await waitFor(() => !supervisor.isRunning(APP_ID));
        return {
            values: supervisor.getRecentEmissions(APP_ID).map(({ value }) => value),
            notes: supervisor.getNotifications(APP_ID).map(({ message }) => message),
            errors: supervisor.getGatedErrors(APP_ID).map(({ message }) => message).join("\n"),
            lifecycle: gate.getApp(APP_ID)?.lifecycle,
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

    for (const { how, end, lifecycle } of [
        { how: "by itself", end: "EMPTY", lifecycle: "stopped" },
        { how: "by an error", end: 'throwError(() => new Error("no more"))', lifecycle: "errored" },
    ]) {
        it(`delivers all it sent when it ends ${how}`, { timeout: 20_000 }, async (t) => {
            const { gate, environment } = install();
            const { ok, code, diagnostics } = await compileAndBundleWatcher(
                environment,
                `
import { concat, EMPTY, finalize, of, throwError } from "rxjs";
import { notify } from "@wyco/core";
export default concat(of(1, 2, 3), ${end}).pipe(finalize(() => notify("info", "bye")));
`,
            );
            assert.ok(ok && code, diagnostics.join("\n"));

            const ended = await run(t, gate, code);
            assert.deepEqual(ended.values, [1, 2, 3]);
            assert.deepEqual(ended.notes, ["bye"]);
            assert.equal(ended.lifecycle, lifecycle);
            assert.equal(ended.errors.includes("no more"), lifecycle === "errored");
        });
    }

    it("is read to the end when it is gone before its last value was read", async (t) => {
        const { gate } = install();
        // The part in the background writes to the same output after the program itself has ended
        const late = `(sleep 0.2; echo '{"type":"emit","value":1}'; echo "last words" >&2) &`;
        const ended = await run(t, gate, late, shell(t));
        assert.deepEqual(ended.values, [1]);
        assert.equal(ended.errors, "last words");
    });

    for (const { doing, program } of [
        {
            doing: "waits",
            // The timer would keep it alive, and its last message can't be written any more
            program: `
interval(50).subscribe();
export default concat(of(1), NEVER).pipe(finalize(() => notify("info", "bye")));`,
        },
        {
            doing: "never pauses",
            program: "export default new Observable<number>((all) => { while (true) all.next(1); });",
        },
    ]) {
        it(`does not outlive the daemon if it ${doing}`, { timeout: 20_000 }, async (t) => {
            const { gate, environment } = install();
            const { ok, code, diagnostics } = await compileAndBundleWatcher(
                environment,
                `
import { concat, finalize, interval, NEVER, Observable, of } from "rxjs";
import { notify } from "@wyco/core";
${program}
`,
            );
            assert.ok(ok && code, diagnostics.join("\n"));

            const supervisor = new WorkerSupervisor(gate);
            t.after(() => supervisor.shutdown());
            supervisor.startWatcher(APP_ID, code);
            await waitFor(() => supervisor.getRecentEmissions(APP_ID).length > 0);
            // What the program notices when the daemon is killed
            const { proc } = supervisor["workers"].get(APP_ID)!;
            for (const pipe of [proc.stdout, proc.stderr, proc.stdin]) {
                pipe.destroy();
            }
            await waitFor(() => !supervisor.isRunning(APP_ID));
        });
    }

    it("is gone once it is stopped, whatever it does about that", { timeout: 20_000 }, async (t) => {
        const { gate } = install();
        const supervisor = new WorkerSupervisor(gate, shell(t));
        // The second leaves something behind that holds on to its output
        for (const going of ["while :; do sleep 0.05; done", "sleep 8 & while :; do sleep 0.05; done"]) {
            supervisor.startWatcher(APP_ID, `trap "" TERM; echo '{"type":"emit","value":1}'; ${going}`);
            await waitFor(() => supervisor.getRecentEmissions(APP_ID).length === 1);
            supervisor.forgetEmissions(APP_ID);
            const { proc } = supervisor["workers"].get(APP_ID)!;
            const startedAt = Date.now();
            await supervisor.stopWatcher(APP_ID);
            assert.equal(proc.signalCode, "SIGKILL");
            assert.ok(Date.now() - startedAt < 4000);
        }
    });

    it("leaves the daemon running if Deno is missing", async (t) => {
        const { gate } = install();
        const ended = await run(t, gate, "", "/nonexistent/deno");
        assert.equal(ended.lifecycle, "errored");
        assert.match(ended.errors, /could not start/);
    });

    it("leaves the daemon running when it does not wait for an answer", async (t) => {
        const { gate } = install();
        const deaf = `exec <&-
echo '{"type":"invoke","req_id":"r1","capability_id":"t.none","input":{}}'
sleep 0.2`;
        // Without a listener, the failed write would be an uncaught error and fail this test
        assert.equal((await run(t, gate, deaf, shell(t))).lifecycle, "stopped");
    });
});
