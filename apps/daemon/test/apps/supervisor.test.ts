import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { Signal } from "@wyco/core";
import {
    McpServerManager,
    WorkerSupervisor,
    WycoGate,
    compileAndBundleWatcher,
    parseWycoYaml,
    typecheckWatcher,
} from "../../dist/exports.js";
import { submitStub } from "../helpers.ts";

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
            const descriptors = gate.registry.descriptorsMap();

            const plan = gate.planApp({
                id: "app_nas_watcher_e2e",
                name: "Home NAS Watcher E2E",
                version: "1.0.0",
                purpose: "Alert on NAS temp > 75°C or share >= 90%",
                capabilities: [
                    { id: "nas.shares.list", tier: "metadata_only" },
                    { id: "nas.metrics.watch", tier: "full" },
                    { id: "nas.service.restart", tier: "full", confirm: "per_invocation" },
                ],
                components: {
                    watcher: {
                        entry: "watcher.ts",
                        runtime: "deno_worker",
                        allowed_capabilities: ["nas.shares.list", "nas.metrics.watch"],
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

            // 1. Compile-time checks catch stripped field (`mountPath`) and disallowed imports
            const badTierCheck = typecheckWatcher(
                plan.manifest,
                descriptors,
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
                plan.manifest,
                descriptors,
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
                plan.manifest,
                descriptors,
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
                        allowed_capabilities: [],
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
        gate.registry.register(
            {
                id: "t.read",
                server_id: "t",
                description: "",
                shape: "request",
                labels: ["sensitive"],
                effect: "none",
                input_schema: { type: "object", properties: {} },
                output_schema: { type: "string" },
                tiers: { full: { reduce: "full" } },
                tier_order: ["full"],
                attested: true,
            },
            async () => {
                throw new Error("PRIVATE_DETAIL");
            },
        );
        const { manifest } = gate.planApp({
            id: "app_failing",
            name: "Failing",
            version: "1.0.0",
            purpose: "Test a failed call",
            capabilities: [{ id: "t.read", tier: "full" }],
            components: {
                watcher: {
                    entry: "watcher.ts",
                    runtime: "deno_worker",
                    allowed_capabilities: ["t.read"],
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
import { catchError, concat, map, NEVER, of } from "rxjs";
import { read } from "@wyco/t";
const said$ = read().pipe(catchError((err: Error) => of(err.message)));
// Stays open, because a program that ends at once can lose its last value
export default concat(said$, NEVER).pipe(map((said) => ({ said })));
`;
        const { ok, code, diagnostics } = await compileAndBundleWatcher(
            manifest,
            gate.registry.descriptorsMap(),
            source,
        );
        assert.ok(ok && code, diagnostics.join("\n"));

        const supervisor = new WorkerSupervisor(gate);
        try {
            supervisor.startWatcher("app_failing", code);
            const said = await waitFor(() => supervisor.getRecentEmissions("app_failing")[0], 10_000);
            assert.deepEqual(said.value, { said: "CALL_FAILED: Capability invocation failed" });
        } finally {
            await supervisor.shutdown();
        }
    });
});
