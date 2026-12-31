import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { CapabilityRegistry, McpServerManager, WycoGate } from "../../dist/exports.js";
import { install, pressed, program, view, type Units } from "../helpers.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

type Body = Record<string, unknown>;

/** A made-up relay with a made-up light strip, which remembers what was set. */
async function startRelay(t: TestContext) {
    const light: Body = { on: true, brightness: 60, color: null, kelvin: 4000, segments: [] };
    const set: Record<string, (body: Body) => Body> = {
        "/power": ({ on }) => ({ on }),
        "/brightness": ({ level }) => ({ brightness: level }),
        "/color": (color) => ({ color, kelvin: null, segments: [] }),
        "/color_temp": ({ kelvin }) => ({ kelvin, color: null, segments: [] }),
    };
    const server = http.createServer(async (req, res) => {
        let text = "";
        for await (const chunk of req) {
            text += chunk;
        }
        if (text) {
            Object.assign(light, set[req.url!]!(JSON.parse(text) as Body));
        }
        res.end(JSON.stringify(light));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    return { light, port: (server.address() as AddressInfo).port };
}

async function until(isDone: () => boolean, what: string, ms = 8000): Promise<void> {
    for (const start = Date.now(); !isDone(); await new Promise((resolve) => setTimeout(resolve, 10))) {
        assert.ok(Date.now() - start < ms, `Timed out waiting for ${what}`);
    }
}

const LIGHT = { "lighting.color": {}, "lighting.scene": {}, "lighting.fade": {} };
const UNITS: Units = {
    build: program(LIGHT),
    modes: view({ "lighting.color": {}, "lighting.scene": {}, "lighting.fade": {}, "lighting.state": {} }),
};

/** wyco with the real lighting source, and the made-up relay. */
async function setup(t: TestContext) {
    const { light, port } = await startRelay(t);
    const registry = new CapabilityRegistry();
    const env = { LIGHTING_PROXY_IP: "127.0.0.1", LIGHTING_PROXY_PORT: String(port) };
    const command = ["node", path.join(root, "examples/servers/dist/lighting.js")];
    registry.loadConfig({ servers: { lighting: { command, env } } });
    const manager = new McpServerManager();
    t.after(() => manager.shutdown());
    await manager.connectAll(registry);
    const gate = new WycoGate({ registry });
    install(gate, UNITS);

    const modes = gate.calls.openSession("modes").id;
    const seen: Array<{ running: string | null }> = [];
    const state = gate.calls.callAsUnit({ sessionId: modes, capabilityId: "lighting.state", input: {} });
    assert.ok(state.status === "ok");
    const following = state.signal$.subscribe(({ value }) => seen.push(value as { running: string | null }));
    t.after(() => following.unsubscribe());

    let presses = 0;
    const press = async (capabilityId: string, input: object) => {
        const result = await gate.calls.invokeAsUnit({ sessionId: modes, capabilityId, input, press: pressed(++presses) });
        assert.equal(result.status, "ok", JSON.stringify(result));
    };
    /** Runs a program that makes the light red, and returns how to end it. */
    const build = async () => {
        const { id: sessionId } = gate.calls.openSession("build");
        const input = { r: 255, g: 0, b: 0 };
        const change = () => gate.calls.invokeAsUnit({ sessionId, capabilityId: "lighting.color", input });
        let result = await change();
        if (result.code === "NOT_IN_CONTROL") {
            // The view has it by now, and the user lends it to the program
            const [device] = registry.devices();
            assert.ok(device.answer(device.status().asking[0].id, "until_done"));
            result = await change();
        }
        assert.equal(result.status, "ok", JSON.stringify(result));
        assert.deepEqual(light.color, input);
        return () => gate.calls.endSession(sessionId);
    };
    return { light, manager, registry, press, build, running: () => seen.at(-1)?.running };
}

describe("The lighting source, once an app gives the light back", { concurrency: true }, () => {
    it("sets the same white and brightness as before", async (t) => {
        const { light, registry, build } = await setup(t);
        assert.equal(registry.get("lighting.control"), undefined, "its tool is for wyco itself");
        assert.equal(registry.devices()[0].name, "the light");
        const stop = await build();
        assert.equal(light.kelvin, null);
        stop();
        await until(() => light.kelvin === 4000, "the light");
        assert.deepEqual(light, { on: true, brightness: 60, color: null, kelvin: 4000, segments: [] });
    });

    it("turns it off again", async (t) => {
        const { light, build } = await setup(t);
        light.on = false;
        const stop = await build();
        assert.equal(light.on, true);
        stop();
        await until(() => light.on === false, "the light");
        assert.equal(light.kelvin, 4000);
    });

    it("goes on with a moving scene", async (t) => {
        const { light, press, build, running } = await setup(t);
        await press("lighting.scene", { name: "aurora", brightness: 35 });
        const stop = await build();
        await until(() => running() === null, "the end of the scene");
        light.brightness = 100;
        stop();
        await until(() => running() === "aurora", "the scene");
        assert.equal(light.brightness, 35);
    });

    it("goes on with a fade, which still ends in time", async (t) => {
        const { light, press, build, running } = await setup(t);
        const startedAt = Date.now();
        await press("lighting.fade", { from: 10, to: 90, minutes: 0.1 });
        await until(() => Number(light.brightness) > 20, "the start of the fade");
        const stop = await build();
        await new Promise((resolve) => setTimeout(resolve, 1000));
        const interruptedAt = Number(light.brightness);
        assert.ok(interruptedAt < 60, `${interruptedAt}%`);
        stop();
        await until(() => running() === "fade", "the fade");
        await until(() => light.brightness === 90, "the end of the fade");
        const seconds = (Date.now() - startedAt) / 1000;
        assert.ok(seconds > 5 && seconds < 7.5, `${seconds} seconds`);
        assert.equal(light.kelvin, 4000);
    });

    it("does so before wyco stops it", async (t) => {
        const { light, manager, build } = await setup(t);
        await build();
        await manager.shutdown();
        assert.equal(light.kelvin, 4000);
    });
});

/** A source whose device forgets nothing, because it is a file, and which can end by itself. */
const FRAGILE = (file: string) => `
import fs from "node:fs";
import { control, createServer, fire } from ${JSON.stringify(path.join(root, "packages/sdk/dist/index.js"))};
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

describe("A source with a device", () => {
    it("gives it back after it was started again too", async (t) => {
        t.mock.method(console, "error", () => {});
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
        assert.equal(registry.devices().length, 1);

        const { id: sessionId } = gate.calls.openSession("build");
        const control = gate.calls.callAsUnit({ sessionId, capabilityId: "lamp.control", input: {} });
        assert.ok(control.status === "ok");
        const heard: unknown[] = [];
        control.signal$.subscribe(({ value }) => heard.push(value));
        await until(() => heard.at(-1) === true, "control");
        const call = (capabilityId: string, input: object = {}) =>
            gate.calls.invokeAsUnit({ sessionId, capabilityId, input });
        await assert.rejects(call("lamp.crash"));
        assert.equal((await call("lamp.set", { to: "red" })).status, "ok");
        assert.deepEqual(heard, [false, true]);
        assert.equal(gate.getUnit("build")!.slot.pausedBy.length, 0);

        gate.calls.endSession(sessionId);
        await until(() => fs.readFileSync(file, "utf8") === "white", "the lamp");
    });
});
