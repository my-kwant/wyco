import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
    DaemonAuth,
    McpServerManager,
    WorkerSupervisor,
    WycoGate,
    createDaemonApp,
    parseWycoYaml,
} from "../../dist/exports.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

describe("M5 North Star End-to-End: Full NAS Demo HTTP + View Bundle + Deno Watcher + /view/json", () => {
    it("executes the complete plan -> compile -> approve -> view-bundle -> start -> /view/json -> kill flow", async () => {
        const configPath = path.join(REPO_ROOT, "examples/mock-nas/wyco.yaml");
        const gate = new WycoGate();
        gate.registry.loadConfig(parseWycoYaml(fs.readFileSync(configPath, "utf8")));

        const mcp = new McpServerManager();
        const supervisor = new WorkerSupervisor(gate);
        const auth = new DaemonAuth();
        const daemon = createDaemonApp(gate, supervisor, { auth });
        const as = (token: string) => ({
            request: (route: string, init: RequestInit = {}) =>
                daemon.request(route, {
                    ...init,
                    headers: { ...init.headers, Authorization: `Bearer ${token}` },
                }),
        });
        const agent = as(auth.agentToken);
        const app = as(auth.shellToken);

        try {
            await mcp.connectAll(gate.registry, path.dirname(configPath));

            // 1. Agent discovers schemas only
            const catRes = await agent.request("/catalogue");
            assert.equal(catRes.status, 200);
            const cat = (await catRes.json()) as {
                capabilities: Array<{ id: string }>;
                attestation: { governed_capabilities: number };
            };
            assert.equal(cat.attestation.governed_capabilities, 5);

            // 2. Agent submits wyco.json plan
            const planRes = await agent.request("/apps/plan", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    id: "app_nas_control_v1",
                    name: "Home NAS Dashboard & Disk Watcher",
                    version: "1.0.0",
                    purpose: "Monitor share capacity, browse local files, and restart NAS services",
                    capabilities: [
                        { id: "nas.shares.list", tier: "metadata_only" },
                        { id: "nas.metrics.watch", tier: "full" },
                        { id: "nas.files.read", tier: "full" },
                        { id: "nas.fan.setTargetTemp", tier: "full" },
                        {
                            id: "nas.service.restart",
                            tier: "full",
                            confirm: "per_invocation",
                            max_calls_per_minute: 2,
                        },
                    ],
                    components: {
                        view: {
                            entry: "view.tsx",
                            runtime: "browser_iframe",
                            allowed_capabilities: [
                                "nas.shares.list",
                                "nas.metrics.watch",
                                "nas.files.read",
                                "nas.fan.setTargetTemp",
                                "nas.service.restart",
                            ],
                            allowed_streams: ["watcher"],
                        },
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
                }),
            });
            assert.equal(planRes.status, 200);

            // 3. Agent submits BOTH watcher.ts and view.tsx; daemon typechecks & bundles both
            const srcRes = await agent.request("/apps/app_nas_control_v1/source", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    watcher: `
import { filter, map, merge, switchMap, tap, throttleTime, timer } from "rxjs";
import { metricsWatch, sharesList } from "@wyco/nas";
import { notify } from "@wyco/core";

const temp$ = metricsWatch({ intervalMs: 25 }).pipe(
    filter((m) => m.tempC > 75),
    throttleTime(60_000),
    map((m) => ({ kind: "temp" as const, message: \`Temp \${m.tempC}C\` })),
);

const cap$ = timer(0, 60_000).pipe(
    switchMap(() => sharesList({})),
    filter((list) => list.some((s) => s.usedPct >= 90)),
    map(() => ({ kind: "capacity" as const, message: "Share >= 90%" })),
);

export default merge(temp$, cap$).pipe(tap((a) => notify("alert", a.message)));
`,
                    view: `
import { useEffect, useState } from "react";
import { metricsWatch, serviceRestart, sharesList } from "@wyco/nas";
import { watcher$ } from "@wyco/app";

export default function NasDashboard() {
    const [temp, setTemp] = useState<number>(0);
    const [count, setCount] = useState<number>(0);
    const [alerts, setAlerts] = useState<number>(0);

    useEffect(() => {
        const s1 = metricsWatch({ intervalMs: 1000 }).subscribe((m) => setTemp(m.tempC));
        const s2 = sharesList({}).subscribe((l) => setCount(l.length));
        const s3 = watcher$.subscribe(() => setAlerts((n) => n + 1));
        return () => {
            s1.unsubscribe();
            s2.unsubscribe();
            s3.unsubscribe();
        };
    }, []);

    return (
        <div>
            <span>{temp} / {count} / {alerts}</span>
            <button onClick={() => void serviceRestart({ name: "smb" })}>Restart</button>
        </div>
    );
}
`,
                }),
            });
            assert.equal(srcRes.status, 200, await srcRes.clone().text());
            const srcBody = (await srcRes.json()) as { ok: boolean; compiled: string[] };
            assert.deepEqual(srcBody.compiled.sort(), ["view", "watcher"]);

            // 4. Unapproved view-bundle must be forbidden (403)
            const unapprovedBundle = await app.request("/apps/app_nas_control_v1/view-bundle");
            assert.equal(unapprovedBundle.status, 403);

            // 5. User approves manifest in Trusted Shell -> view-bundle now served (self-contained JS)
            const approveRes = await app.request("/apps/app_nas_control_v1/approve", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    digest: gate.approvalDigest(gate.getApp("app_nas_control_v1")!),
                }),
            });
            assert.equal(approveRes.status, 200);

            const bundleRes = await app.request("/apps/app_nas_control_v1/view-bundle");
            assert.equal(bundleRes.status, 200);
            const bundleJs = await bundleRes.text();
            assert.ok(bundleJs.length > 10_000, "Expected self-contained React + RxJS bundle");
            assert.match(bundleJs, /__wycoPort/);
            assert.match(bundleJs, /subscribe_stream/);

            // 6. Start Deno watcher and verify live status & alerts
            const startRes = await app.request("/apps/app_nas_control_v1/start", {
                method: "POST",
            });
            assert.equal(startRes.status, 200);

            // Poll briefly until watcher emits both alerts
            let ready = false;
            for (let i = 0; i < 60; i++) {
                const st = (await (
                    await app.request("/apps/app_nas_control_v1/status")
                ).json()) as {
                    watcher_running: boolean;
                    recent_emissions: Array<{ value: { kind: string } }>;
                    notifications: unknown[];
                };
                const kinds = new Set(st.recent_emissions.map((e) => e.value.kind));
                if (st.watcher_running && kinds.has("temp") && kinds.has("capacity")) {
                    ready = true;
                    assert.ok(st.notifications.length >= 2);
                    break;
                }
                await new Promise((r) => setTimeout(r, 50));
            }
            assert.equal(ready, true, "Watcher should emit temp & capacity alerts");

            // 7. view_only direct call populates /view/json and returns nothing to the agent
            const vjInvoke = await agent.request("/invoke/agent", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    capability_id: "nas.files.read",
                    tier: "full",
                    channel: "view_only",
                    input: { path: "/mnt/pool0/backups/status.log" },
                    purpose: "Show backup log to user only",
                }),
            });
            assert.equal(vjInvoke.status, 200);
            assert.doesNotMatch(await vjInvoke.text(), /snapshot_042/);

            const vjList = (await (await app.request("/view/json")).json()) as {
                entries: Array<{ capability_id: string; signal: { value: { content: string } } }>;
            };
            assert.equal(vjList.entries.length, 1);
            assert.match(vjList.entries[0].signal.value.content, /snapshot_042/);

            // 8. Kill-switch stops watcher cleanly
            const stopRes = await app.request("/apps/app_nas_control_v1/stop", {
                method: "POST",
            });
            assert.equal(stopRes.status, 200);
        } finally {
            await supervisor.shutdown();
            await mcp.shutdown();
        }
    });
});
