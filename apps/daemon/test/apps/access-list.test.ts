import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { CapabilityDescriptor } from "@wyco/core";
import { DiskAppStore, WycoGate } from "../../dist/exports.js";
import { submitStub } from "../helpers.ts";

/** Two apps that a daemon saved when each component still had its own list of capabilities. */
const SAVED_BEFORE = path.join(import.meta.dirname, "../fixtures/before-used-by");

const CAPABILITIES: Record<string, Partial<CapabilityDescriptor>> = {
    "room.temperature": {},
    "home.act": { effect: "mutating" },
    "web.search": { labels: ["external"] },
    "files.read": { labels: ["sensitive"] },
};

const PROGRAM_OUTPUT = { type: "object", properties: {}, additionalProperties: false };

type UsedBy = Record<string, string[]>;

/** What both saved apps may use, in the new form. */
const AS_SAVED: UsedBy = {
    "room.temperature": ["view", "watcher"],
    "home.act": ["view"],
    "web.search": ["view"],
};

function manifest(id: string, usedBy: UsedBy, version = "2.0.0") {
    return {
        id,
        name: id,
        version,
        purpose: "Try the list of access",
        capabilities: Object.entries(usedBy).map(([capability, used_by]) => ({
            id: capability,
            tier: "full",
            used_by,
            ...(capability === "home.act" ? { max_calls_per_minute: 5 } : {}),
        })),
        components: { view: { allowed_streams: ["watcher"] }, watcher: { output_schema: PROGRAM_OUTPUT } },
    };
}

function gateOn(stateDir?: string) {
    const gate = new WycoGate(stateDir ? { store: new DiskAppStore(stateDir) } : {});
    for (const [id, over] of Object.entries(CAPABILITIES)) {
        gate.registry.register(
            {
                id,
                server_id: id.split(".")[0],
                description: id,
                shape: "request",
                labels: [],
                effect: "none",
                input_schema: { type: "object", properties: {} },
                output_schema: { type: "string" },
                tiers: { full: { reduce: "full" } },
                tier_order: ["full"],
                attested: true,
                ...over,
            },
            async () => "ok",
        );
    }

    const install = (usedBy: UsedBy) => {
        gate.planApp(manifest("app", usedBy));
        submitStub(gate, "app");
        gate.approveApp("app");
        return gate.getApp("app")!.slot;
    };
    const reasons = (usedBy: UsedBy, id = "app") => gate.planApp(manifest(id, usedBy, "3.0.0")).escalation_reasons;
    const call = async (component: "view" | "watcher", capabilityId: string, id = "app") => {
        const sessionId = gate.openSession(id, component).id;
        const result = await gate.invokeAsApp({ sessionId, capabilityId, input: {} });
        return result.status === "error" ? result.code : result.status;
    };
    return { gate, install, reasons, call };
}

function upgraded(t: TestContext) {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-access-"));
    t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
    fs.cpSync(SAVED_BEFORE, stateDir, { recursive: true });

    const opened = gateOn(stateDir);
    opened.gate.hydrateFromStore();
    return { stateDir, ...opened };
}

describe("One list of access (M7.5)", () => {
    it("lets a component use only what names it, whatever it asks for", async () => {
        const { install, call } = gateOn();
        install(AS_SAVED);
        assert.equal(await call("view", "home.act"), "ok");
        assert.equal(await call("watcher", "room.temperature"), "ok");
        assert.equal(await call("watcher", "home.act"), "FORBIDDEN_CAPABILITY");
        assert.equal(await call("view", "files.read"), "FORBIDDEN_CAPABILITY");
    });

    it("declares to each component only what it may use", () => {
        const { environments } = gateOn().gate.planApp(manifest("app", AS_SAVED));
        assert.match(environments.view!.dts, /@wyco\/home/);
        assert.match(environments.watcher!.dts, /@wyco\/room/);
        assert.doesNotMatch(environments.watcher!.dts, /@wyco\/(home|web)/);
    });

    it("asks before another component may use something, and only then", () => {
        const { install, reasons } = gateOn();
        install(AS_SAVED);
        assert.deepEqual(reasons({ ...AS_SAVED, "home.act": ["watcher", "view"] }), [
            'Lets the background program use "home.act"',
        ]);
        assert.deepEqual(reasons({ ...AS_SAVED, "home.act": ["watcher"] }), ['Lets the background program use "home.act"']);
        assert.deepEqual(reasons({ ...AS_SAVED, "room.temperature": ["view"] }), []);
        assert.deepEqual(reasons({ ...AS_SAVED, "room.temperature": ["watcher", "view", "view"] }), []);
    });

    it("does not ask when a change is taken away from the program", () => {
        const { install, reasons } = gateOn();
        install({ "home.act": ["view", "watcher"] });
        assert.deepEqual(reasons({ "home.act": ["view"] }), []);
    });

    it("leaves a view running when only the program loses something", () => {
        const { gate, install } = gateOn();
        install({ ...AS_SAVED, "home.act": ["view", "watcher"] });
        const session = gate.openSession("app", "view").id;
        const program = gate.openSession("app", "watcher").id;

        gate.planApp(manifest("app", AS_SAVED, "3.0.0"));
        assert.equal(submitStub(gate, "app").status, "active");
        assert.ok(gate.callerOf(session));
        assert.equal(gate.callerOf(program), null);
    });

    it("tells an agent that still writes the old form what to write instead", () => {
        const { gate } = gateOn();
        const old = {
            ...manifest("app", {}),
            capabilities: [{ id: "home.act", tier: "full" }],
            components: { view: { entry: "view.tsx", runtime: "browser_iframe", allowed_capabilities: ["home.act"] } },
        };
        assert.throws(() => gate.planApp(old), /used_by.*allowed_capabilities/s);
    });
});

describe("Apps saved before the list of access (M7.5)", () => {
    const APPS = ["with_updates", "before_updates"];

    it("open as before, without asking", async (t) => {
        const { gate, call } = upgraded(t);
        for (const id of APPS) {
            const app = gate.getApp(id);
            assert.ok(app?.active, id);
            assert.equal(app.active.manifest.version, "1.0.0");
            assert.equal(await call("view", "home.act", id), "ok");
            assert.equal(await call("watcher", "room.temperature", id), "ok");
            assert.equal(await call("watcher", "home.act", id), "FORBIDDEN_CAPABILITY");
        }
        assert.equal(gate.getApp("before_updates")!.waiting, null);
    });

    it("keep asking what they asked, also because of access that nothing uses", async (t) => {
        const { gate, call } = upgraded(t);
        for (const id of APPS) {
            const { manifest: saved } = gate.getApp(id)!.active!;
            assert.deepEqual(gate.confirmationsFor(saved), {
                "room.temperature": "none",
                "home.act": "none",
                "web.search": "per_invocation",
                "files.read": "none",
            });
            assert.equal(await call("view", "files.read", id), "FORBIDDEN_CAPABILITY");
        }
    });

    it("still wait for the user where they did, for the same reason", (t) => {
        const { gate } = upgraded(t);
        const { waiting } = gate.getApp("with_updates")!;
        assert.deepEqual(waiting?.reasons, ['Lets the background program use "home.act"']);

        gate.approveApp("with_updates");
        assert.equal(gate.getApp("with_updates")!.active?.manifest.version, "1.1.0");
    });

    it("are revised to the new form without asking", (t) => {
        const { stateDir, gate, reasons } = upgraded(t);
        for (const id of APPS) {
            assert.deepEqual(reasons(AS_SAVED, id), []);
            assert.equal(submitStub(gate, id).status, "active");
            assert.deepEqual(reasons({ ...AS_SAVED, "files.read": ["view"] }, id), ['Added new capability "files.read"']);
        }

        const restarted = gateOn(stateDir).gate;
        restarted.hydrateFromStore();
        assert.equal(restarted.getApp("before_updates")!.active?.manifest.version, "3.0.0");
    });

    it("take new code on its own, and go on asking the same", (t) => {
        const { gate } = upgraded(t);
        for (const id of ["before_updates", "with_updates"]) {
            if (gate.getApp(id)!.waiting) {
                gate.declineUpdate(id);
            }
            assert.equal(submitStub(gate, id).status, "active");
            assert.equal(gate.confirmationsFor(gate.getApp(id)!.active!.manifest)["web.search"], "per_invocation");
        }
    });

    it("ask when a component gets access that was granted but unused", (t) => {
        const { gate } = upgraded(t);
        const next = manifest("with_updates", { ...AS_SAVED, "files.read": ["view"] }, "3.0.0");
        assert.deepEqual(gate.planApp(next).escalation_reasons, ['Lets the view use "files.read"']);
    });

    it("are not changed on disk by being read", (t) => {
        const { stateDir } = upgraded(t);
        const revisions = path.join("apps", "with_updates", "revisions");
        for (const name of fs.readdirSync(path.join(SAVED_BEFORE, revisions))) {
            const file = path.join(revisions, name, "manifest.json");
            const [before, after] = [SAVED_BEFORE, stateDir].map((dir) => fs.readFileSync(path.join(dir, file), "utf8"));
            assert.equal(after, before);
        }
    });
});
