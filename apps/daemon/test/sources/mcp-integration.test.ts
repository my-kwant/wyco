import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lastValueFrom, take, toArray } from "rxjs";
import {
    McpServerManager,
    WycoGate,
    parseWycoYaml,
} from "../../dist/exports.js";
import { install, program, view } from "../helpers.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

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

            const shared = { "nas.shares.list": { tier: "metadata_only" }, "nas.metrics.watch": {} };
            const units = {
                board: view({
                    ...shared,
                    "nas.files.read": {},
                    "nas.fan.setTargetTemp": {},
                    "nas.service.restart": { confirm: "per_invocation" as const, max_calls_per_minute: 2 },
                }),
                alerts: program(shared),
            };
            // The declarations carry the limits from the source's Zod schemas
            const planned = gate.planUnits({ units });
            assert.match(planned.board!.declarations, /@minimum 30/);
            assert.match(planned.board!.declarations, /@maximum 80/);
            assert.match(planned.board!.declarations, /@default 55/);
            assert.doesNotMatch(planned.alerts!.declarations, /mountPath/);

            install(gate, units);
            const board = gate.calls.openSession("board").id;
            const alerts = gate.calls.openSession("alerts").id;

            // 1. Live stdio invoke of shares.list projected to metadata_only (no mountPath/quotaBytes!)
            const sharesRes = await gate.calls.invokeAsUnit({
                sessionId: alerts,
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
            const hotRes = await gate.calls.invokeAsUnit({
                sessionId: board,
                capabilityId: "nas.fan.setTargetTemp",
                input: { targetTempC: 95 },
            });
            assert.equal(hotRes.status, "error");
            assert.equal(hotRes.code, "INVALID_INPUT");

            const safeRes = await gate.calls.invokeAsUnit({
                sessionId: board,
                capabilityId: "nas.fan.setTargetTemp",
                input: { targetTempC: 65 },
            });
            assert.equal(safeRes.status, "ok");
            assert.deepEqual(safeRes.signal?.value, { ok: true, appliedTempC: 65 });

            // 3. Destructive service.restart requires confirmation, then executes over stdio
            const needConfirm = await gate.calls.invokeAsUnit({
                sessionId: board,
                capabilityId: "nas.service.restart",
                input: { name: "smb" },
            });
            assert.equal(needConfirm.status, "awaiting_approval");
            await gate.decideRequest(needConfirm.request_id!, "confirmation", "approve", "nas.service.restart");

            const restarted = await gate.calls.invokeAsUnit({
                sessionId: board,
                capabilityId: "nas.service.restart",
                input: { name: "smb" },
                confirmationId: needConfirm.request_id,
            });
            assert.equal(restarted.status, "ok");
            assert.equal((restarted.signal?.value as { service: string }).service, "smb");

            // 4. Live streaming of metrics.watch over stdio MCP -> Signal<T> frames, then clean cancel
            const streamRes = gate.calls.callAsUnit({
                sessionId: alerts,
                capabilityId: "nas.metrics.watch",
                input: { intervalMs: 25 },
            });
            assert.ok(streamRes.status === "ok");
            const received = await lastValueFrom(streamRes.signal$.pipe(take(3), toArray()));
            assert.ok(received.every((sig) => sig.sources[0].capability_id === "nas.metrics.watch"));
            const temperatures = received.map((sig) => (sig.value as { tempC: number }).tempC);
            assert.deepEqual(temperatures, [58, 79, 82]);
        } finally {
            await manager.shutdown();
        }
    });
});
