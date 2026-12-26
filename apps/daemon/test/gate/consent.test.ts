import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { CapabilityDescriptor, DisclosureTierSpec } from "@wyco/core";
import { CapabilityRegistry, DiskAppStore, McpServerManager, WycoGate, parseWycoYaml } from "../../dist/exports.js";
import { submitStub } from "../helpers.ts";

function capability(id: string, over: Partial<CapabilityDescriptor> = {}): CapabilityDescriptor {
    return {
        id,
        server_id: id.split(".")[0],
        description: id,
        shape: "request",
        labels: [],
        effect: "none",
        input_schema: { type: "object", properties: {} },
        output_schema: {},
        tiers: { full: { reduce: "full" } },
        tier_order: ["full"],
        attested: true,
        ...over,
    };
}

function manifest(id: string, grant: Record<string, unknown>, version = "1.0.0") {
    return {
        id,
        name: id,
        version,
        purpose: "Test what the user set",
        capabilities: [grant],
        components: {
            view: { entry: "view.tsx", runtime: "browser_iframe", allowed_capabilities: [grant.id] },
        },
    };
}

function configured(yaml: string): CapabilityRegistry {
    const registry = new CapabilityRegistry();
    registry.loadConfig(parseWycoYaml(yaml));
    return registry;
}

describe("limits on input that the user set in wyco.yaml", () => {
    /** Calls `files.read` from an app that adds its own limits, and tells whether it got through. */
    async function read(userLimits: object, appLimits: object, input: unknown): Promise<string> {
        const registry = configured(
            `servers: { files: { command: [x], overrides: { read: { input_constraints: ${JSON.stringify(userLimits)} } } } }`,
        );
        const input_schema = {
            type: "object",
            properties: { path: { type: "string" }, tags: { type: "array" }, mode: { type: "string" } },
        };
        registry.register(capability("files.read", { input_schema }), async () => "content");

        const gate = new WycoGate({ registry });
        gate.planApp(manifest("reader", { id: "files.read", tier: "full", input_constraints: appLimits }));
        submitStub(gate, "reader");
        gate.approveApp("reader");

        const sessionId = gate.openSession("reader", "view").id;
        const result = await gate.invokeAsApp({ sessionId, capabilityId: "files.read", input });
        return result.status === "error" ? (result.code ?? "error") : result.status;
    }

    const limit = (field: string, limits: object) => ({ properties: { [field]: limits } });

    it("hold when an app sets a looser pattern, enum or const of its own", async () => {
        const media = limit("path", { pattern: "^/media/" });
        assert.equal(await read(media, limit("path", { pattern: ".*" }), { path: "/etc/passwd" }), "INVALID_INPUT");
        assert.equal(await read(media, limit("path", { pattern: ".*" }), { path: "/media/a" }), "ok");

        const safe = limit("mode", { enum: ["read", "list"] });
        assert.equal(await read(safe, limit("mode", { enum: ["read", "write"] }), { mode: "write" }), "INVALID_INPUT");
        assert.equal(await read(safe, limit("mode", { const: "write" }), { mode: "write" }), "INVALID_INPUT");
    });

    it("do not replace the app's own limits, whatever the keyword", async () => {
        const media = limit("path", { pattern: "^/media/" });
        const two = limit("tags", { maxItems: 2 });
        assert.equal(await read(media, two, { path: "/media/a", tags: [1, 2, 3] }), "INVALID_INPUT");
        assert.equal(await read(media, two, { path: "/media/a", tags: [1, 2] }), "ok");

        const films = limit("path", { pattern: "/films/" });
        assert.equal(await read(media, films, { path: "/media/music/a" }), "INVALID_INPUT");
        assert.equal(await read(media, films, { path: "/media/films/a" }), "ok");
    });
});

describe("defaults for a whole source in wyco.yaml", () => {
    /** Starts a server that lists these tools, and gives what wyco makes of them. */
    async function connect(defaults: object | undefined, tools: object[]) {
        const server = `
            require("readline").createInterface({ input: process.stdin }).on("line", (l) => {
                const m = JSON.parse(l);
                if (m.id) console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: ${JSON.stringify(tools)} } }));
            });`;
        const registry = new CapabilityRegistry();
        registry.loadConfig({ servers: { s: { command: ["node", "-e", server], defaults } } });

        const manager = new McpServerManager();
        try {
            const found = await manager.connectAll(registry);
            return Object.fromEntries(found.map((cap) => [cap.id, [[...cap.labels].sort(), cap.effect]]));
        } finally {
            await manager.shutdown();
        }
    }

    const plain = { name: "plain" };
    const reads = { name: "reads", annotations: { readOnlyHint: true, openWorldHint: false } };
    const online = { name: "online", annotations: { readOnlyHint: true, openWorldHint: true } };
    const wipes = { name: "wipes", annotations: { destructiveHint: true } };
    const own = {
        name: "own",
        _meta: { wyco: { id: "s.own", labels: ["untrusted"], effect: "destructive", attested: true } },
    };

    it("replace what wyco would guess", async () => {
        assert.deepEqual(await connect(undefined, [plain, reads]), {
            "s.plain": [["external", "untrusted"], "mutating"],
            "s.reads": [["untrusted"], "none"],
        });
        assert.deepEqual(await connect({ labels: ["sensitive"], effect: "none" }, [plain, reads]), {
            "s.plain": [["sensitive"], "none"],
            "s.reads": [["sensitive"], "none"],
        });
    });

    it("never lower what the source says about itself", async () => {
        assert.deepEqual(await connect({ labels: ["sensitive"], effect: "none" }, [online, wipes, own]), {
            "s.online": [["external", "sensitive"], "none"],
            "s.wipes": [["sensitive"], "destructive"],
            "s.own": [["sensitive", "untrusted"], "destructive"],
        });
    });

    it("can be stricter than the source", async () => {
        assert.deepEqual(await connect({ effect: "destructive" }, [reads, own]), {
            "s.reads": [["untrusted"], "destructive"],
            "s.own": [["untrusted"], "destructive"],
        });
    });
});

describe("a change of tier", () => {
    const TIERS: Record<string, DisclosureTierSpec> = {
        full: { reduce: "full" },
        exists: { reduce: "exists" },
        count: { reduce: "count" },
        names: { fields: ["name", "owner.name"] },
        owners: { fields: ["name", "owner"] },
        sizes: { fields: ["size"] },
    };

    /** Whether an update from one tier to the other waits for the user. */
    function asks(from: string, to: string, over: Partial<CapabilityDescriptor> = {}): boolean {
        const gate = new WycoGate();
        const tiers = { tiers: TIERS, tier_order: Object.keys(TIERS) };
        gate.registry.register(
            capability("notes.list", { ...tiers, output_schema: { type: "array" }, ...over }),
            async () => [],
        );
        gate.planApp(manifest("notes", { id: "notes.list", tier: from }));
        submitStub(gate, "notes");
        gate.approveApp("notes");
        return gate.planApp(manifest("notes", { id: "notes.list", tier: to }, "2.0.0")).requires_reapproval;
    }

    it("asks if the new one can show more, whatever order the tiers are listed in", () => {
        assert.equal(asks("count", "full"), true);
        assert.equal(asks("names", "full"), true);
        assert.equal(asks("exists", "count"), true);
        assert.equal(asks("count", "names"), true);
        assert.equal(asks("names", "owners"), true);
        assert.equal(asks("names", "sizes"), true);
    });

    it("does not ask if the old one showed all of it", () => {
        assert.equal(asks("full", "count"), false);
        assert.equal(asks("full", "sizes"), false);
        assert.equal(asks("owners", "names"), false);
        assert.equal(asks("names", "exists"), false);
        assert.equal(asks("names", "count"), false);
    });

    it("asks for the number of keys, which can say something the chosen fields don't", () => {
        assert.equal(asks("names", "count", { output_schema: { type: "object" } }), true);
    });

    it("keeps the order a source states, and puts the user's own tiers before wider ones", () => {
        const registry = configured(`
servers:
  s:
    command: [x]
    overrides:
      issues:
        tiers:
          titles: { fields: [title] }
          any: { reduce: exists }
`);
        const tiers = { full: TIERS.full, count: TIERS.count };
        const stated = registry.register(capability("s.plain", { tiers, tier_order: ["count", "full"] }));
        assert.deepEqual(stated.tier_order, ["count", "full"]);

        const misspelled = capability("s.typo", { tiers, tier_order: ["cuont", "full", "full"] });
        assert.deepEqual(registry.register(misspelled).tier_order, ["count", "full"]);

        const issues = registry.register(capability("s.issues"));
        assert.deepEqual(issues.tier_order, ["any", "titles", "full"]);
    });
});

describe("the ID of an application", () => {
    function gateWithStore(t: TestContext) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-ids-"));
        t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

        const open = () => {
            const gate = new WycoGate({ store: new DiskAppStore(dir) });
            gate.registry.register(capability("notes.list"), async () => []);
            gate.hydrateFromStore();
            return gate;
        };
        return { open, dir };
    }

    const plan = (gate: WycoGate, id: string) => gate.planApp(manifest(id, { id: "notes.list", tier: "full" }));

    it("cannot be one that another app's folder would hide", (t) => {
        const { open } = gateWithStore(t);
        const gate = open();
        plan(gate, "home_nas");
        submitStub(gate, "home_nas");
        gate.approveApp("home_nas");

        assert.throws(() => plan(gate, "home/nas"), /letters, digits/);
        assert.throws(() => plan(gate, "Home_NAS"), /too close to "home_nas"/);
        assert.equal(open().getApp("home_nas")?.active?.manifest.id, "home_nas");
    });

    it("must be safe as the name of a folder", (t) => {
        const { open } = gateWithStore(t);
        const gate = open();
        for (const id of ["..", ".hidden", "a b", "é", "a\\b", "x".repeat(101)]) {
            assert.throws(() => plan(gate, id), /letters, digits/, id);
        }
        for (const id of ["app_nas_control_v1", "home-nas.2", "7"]) {
            assert.doesNotThrow(() => plan(gate, id), id);
        }
    });

    it("keeps working for an app that already has another kind", (t) => {
        const { open, dir } = gateWithStore(t);
        const store = new DiskAppStore(dir);
        const old = manifest("home/nas", { id: "notes.list", tier: "full" }) as never;
        store.saveApp({
            id: "home/nas",
            lifecycle: "approved",
            plannedManifest: old,
            frozenManifest: old,
            props: {},
            sources: { view: "export default () => null" },
            updated_at: 1,
        });

        const gate = open();
        assert.doesNotThrow(() => plan(gate, "home/nas"));
        assert.throws(() => plan(gate, "home_nas"), /too close to "home\/nas"/);
    });
});
