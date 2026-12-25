import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
    McpServerManager,
    WycoGate,
    parseWycoYaml,
} from "../dist/index.js";
import { submitStub } from "./helpers.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

describe("M3 End-to-End: Daemon spawns Mock NAS (@wyco/sdk) via wyco.yaml over stdio MCP", () => {
    it("discovers capabilities, projects shares.list to metadata_only, enforces Zod bounds, and streams metrics.watch", async () => {
        const gate = new WycoGate();
        const cfg = parseWycoYaml(`
servers:
  nas:
    command: ["node", "examples/mock-nas/dist/index.js"]
`);
        gate.registry.loadConfig(cfg);

        const manager = new McpServerManager();
        try {
            const discovered = await manager.connectAll(gate.registry, REPO_ROOT);
            const ids = discovered.map((d) => d.id).sort();
            assert.deepEqual(ids, [
                "nas.fan.setTargetTemp",
                "nas.files.read",
                "nas.metrics.watch",
                "nas.service.restart",
                "nas.shares.list",
            ]);

            // Plan & approve NAS Demo manifest
            const plan = gate.planApp({
                id: "app_nas_control_v1",
                name: "Home NAS Dashboard & Disk Watcher",
                version: "1.0.0",
                purpose: "Monitor shares, watch live metrics, and control fan/services",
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
            });

            // Generated view .d.ts carries Zod .min/.max/.describe JSDoc from mock-nas!
            assert.match(plan.environments.view!.dts, /@minimum 30/);
            assert.match(plan.environments.view!.dts, /@maximum 80/);
            assert.match(plan.environments.view!.dts, /@default 55/);
            assert.doesNotMatch(plan.environments.watcher!.dts, /mountPath/);

            submitStub(gate, "app_nas_control_v1");
            gate.approveApp("app_nas_control_v1");

            // 1. Live stdio invoke of shares.list projected to metadata_only (no mountPath/quotaBytes!)
            const sharesRes = await gate.invokeAsApp({
                appId: "app_nas_control_v1",
                component: "watcher",
                capabilityId: "nas.shares.list",
                input: {},
            });
            assert.equal(sharesRes.status, "ok");
            assert.deepEqual(sharesRes.signal?.value, [
                { name: "media", usedPct: 45 },
                { name: "backups", usedPct: 94 },
                { name: "photos", usedPct: 72 },
            ]);
            assert.equal(sharesRes.signal?.sources[0].disclosure_tier_id, "metadata_only");

            // 2. Daemon rejects targetTempC=95 at the gate (from Zod .max(80) transferred via MCP!)
            const hotRes = await gate.invokeAsApp({
                appId: "app_nas_control_v1",
                component: "view",
                capabilityId: "nas.fan.setTargetTemp",
                input: { targetTempC: 95 },
            });
            assert.equal(hotRes.status, "error");
            assert.equal(hotRes.code, "INVALID_INPUT");

            const safeRes = await gate.invokeAsApp({
                appId: "app_nas_control_v1",
                component: "view",
                capabilityId: "nas.fan.setTargetTemp",
                input: { targetTempC: 65 },
            });
            assert.equal(safeRes.status, "ok");
            assert.deepEqual(safeRes.signal?.value, { ok: true, appliedTempC: 65 });

            // 3. Destructive service.restart requires confirmation, then executes over stdio
            const needConfirm = await gate.invokeAsApp({
                appId: "app_nas_control_v1",
                component: "view",
                capabilityId: "nas.service.restart",
                input: { name: "smb" },
            });
            assert.equal(needConfirm.status, "awaiting_approval");
            await gate.decideRequest(needConfirm.request_id!, "confirmation", "approve");

            const restarted = await gate.invokeAsApp({
                appId: "app_nas_control_v1",
                component: "view",
                capabilityId: "nas.service.restart",
                input: { name: "smb" },
                confirmationId: needConfirm.request_id,
            });
            assert.equal(restarted.status, "ok");
            assert.equal((restarted.signal?.value as { service: string }).service, "smb");

            // 4. Live streaming of metrics.watch over stdio MCP -> Signal<T> frames, then clean cancel
            const abort = new AbortController();
            const streamRes = await gate.streamAsApp({
                appId: "app_nas_control_v1",
                component: "watcher",
                capabilityId: "nas.metrics.watch",
                input: { intervalMs: 25 },
                signal: abort.signal,
            });
            assert.equal(streamRes.status, "ok");
            if (streamRes.status === "ok") {
                const received: Array<{ cpuPct: number; tempC: number }> = [];
                for await (const sig of streamRes.stream) {
                    assert.equal(sig.sources[0].capability_id, "nas.metrics.watch");
                    received.push(sig.value as { cpuPct: number; tempC: number });
                    if (received.length >= 3) {
                        abort.abort();
                        break;
                    }
                }
                assert.equal(received.length, 3);
                assert.equal(received[0].tempC, 58);
                assert.equal(received[1].tempC, 79);
                assert.equal(received[2].tempC, 82);
            }
        } finally {
            await manager.shutdown();
        }
    });
});
