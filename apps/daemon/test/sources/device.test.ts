import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { CapabilityRegistry, McpServerManager, WycoGate } from "../../dist/exports.js";
import { install, program } from "../helpers.ts";

async function until(isDone: () => boolean, what: string, ms = 8000): Promise<void> {
    for (const start = Date.now(); !isDone(); await new Promise((resolve) => setTimeout(resolve, 10))) {
        assert.ok(Date.now() - start < ms, `Timed out waiting for ${what}`);
    }
}

/** A source whose device forgets nothing, because it is a file, and which can end by itself. */
const FRAGILE = (file: string) => `
import fs from "node:fs";
import { control, createServer, fire } from ${JSON.stringify(import.meta.resolve("@wyco/sdk"))};
import { z } from ${JSON.stringify(import.meta.resolve("zod"))};
const file = ${JSON.stringify(file)};
const lamp = createServer("lamp", { description: "" });
lamp.register(control({
    device: "the lamp",
    state: z.string(),
    save: async () => fs.readFileSync(file, "utf8"),
    restore: async (_, saved) => fs.writeFileSync(file, saved),
}));
lamp.register(fire("set", {
    description: "", effect: "mutating", input: z.object({ to: z.string() }),
    handler: (_, { to }) => fs.writeFileSync(file, to),
}));
lamp.register(fire("crash", { description: "", effect: "mutating", handler: () => process.exit(1) }));
await lamp.serve();`;

/** wyco with the lamp, which is white, and a unit that may set it. */
async function setup(t: TestContext) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-lamp-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "lamp");
    fs.writeFileSync(file, "white");
    fs.writeFileSync(path.join(dir, "lamp.mjs"), FRAGILE(file));

    const registry = new CapabilityRegistry();
    registry.loadConfig({ servers: { lamp: { command: ["node", path.join(dir, "lamp.mjs")] } } });
    const manager = new McpServerManager();
    t.after(() => manager.shutdown());
    await manager.connectAll(registry);
    const gate = new WycoGate({ registry });
    install(gate, { build: program({ "lamp.set": {}, "lamp.crash": {} }) });
    const { id: sessionId } = gate.calls.openSession("build");
    return {
        color: () => fs.readFileSync(file, "utf8"),
        call: (capabilityId: string, input: object = {}) =>
            gate.calls.invokeAsUnit({ sessionId, capabilityId, input }),
        gate,
        manager,
        registry,
        sessionId,
    };
}

describe("A source with a device", () => {
    it("tells wyco its name, and has no tool for it that an app could use", async (t) => {
        const { registry } = await setup(t);
        assert.deepEqual(registry.devices().map(({ name }) => name), ["the lamp"]);
        assert.equal(registry.get("lamp.control"), undefined);
    });

    it("gives it back before wyco stops the source", async (t) => {
        const { call, color, manager } = await setup(t);
        assert.equal((await call("lamp.set", { to: "red" })).status, "ok");
        assert.equal(color(), "red");
        await manager.shutdown();
        assert.equal(color(), "white");
    });

    it("gives it back after it was started again too", async (t) => {
        t.mock.method(console, "error", () => {});
        const { call, color, gate, sessionId } = await setup(t);
        const control = gate.calls.callAsUnit({ sessionId, capabilityId: "lamp.control", input: {} });
        assert.ok(control.status === "ok");
        const heard: unknown[] = [];
        control.signal$.subscribe(({ value }) => heard.push(value));
        await until(() => heard.at(-1) === true, "control");
        await assert.rejects(call("lamp.crash"));
        assert.equal((await call("lamp.set", { to: "red" })).status, "ok");
        assert.deepEqual(heard, [false, true]);
        assert.equal(gate.getUnit("build")!.slot.pausedBy.length, 0);

        gate.calls.endSession(sessionId);
        await until(() => color() === "white", "the lamp");
    });
});
