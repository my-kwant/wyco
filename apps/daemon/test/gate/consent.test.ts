import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import {
    ApplicationManifestSchema,
    type CapabilityDescriptor,
    type DisclosureTierSpec,
} from "@wyco/core";
import {
    CapabilityRegistry,
    DiskAppStore,
    McpServerManager,
    WycoGate,
    mcpToolToDescriptor,
    parseWycoYaml,
    projectValue,
} from "../../dist/exports.js";
import { asksOf, environmentOf, submitStub } from "../helpers.ts";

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
        capabilities: [{ used_by: ["view"], ...grant }] as Record<string, unknown>[],
        components: { view: {} },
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

describe("limits on input that no call could meet", () => {
    const input_schema = {
        type: "object",
        properties: {
            from: { type: "string" },
            days: { type: "integer" },
            place: { type: "object", properties: { room: {}, floor: {} }, required: ["room"] },
        },
        required: ["from", "place"],
    };
    const plan = (limits: object) => () => {
        const gate = new WycoGate();
        gate.registry.register(capability("calendar.events", { input_schema }));
        gate.planApp(manifest("agenda", { id: "calendar.events", tier: "full", input_constraints: limits }));
    };
    const days = { days: { maximum: 1 } };

    it("are refused, with the fields that they forbid", () => {
        assert.throws(plan({ properties: days, additionalProperties: false }), /"calendar\.events".*"from", "place"/);
        const closed = { properties: { floor: {} }, additionalProperties: false };
        assert.throws(plan({ properties: { ...days, place: closed } }), /they forbid "place\.room",/);
    });

    it("are told from those that a call can meet", () => {
        assert.doesNotThrow(plan({ properties: days }));
        assert.doesNotThrow(plan({ properties: { ...days, from: {}, place: {} }, additionalProperties: false }));
        // Without "days", which no call needs
        assert.doesNotThrow(plan({ properties: { from: {}, place: {} }, additionalProperties: false }));
        assert.doesNotThrow(plan({ patternProperties: { ".": {} }, additionalProperties: false }));
    });
});

describe("defaults for a whole source in wyco.yaml", () => {
    /** Starts a server that lists these tools, and gives what wyco makes of them. */
    async function connect(settings: object, tools: object[]) {
        const server = `
            require("readline").createInterface({ input: process.stdin }).on("line", (l) => {
                const m = JSON.parse(l);
                if (m.id) console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: ${JSON.stringify(tools)} } }));
            });`;
        const registry = new CapabilityRegistry();
        registry.loadConfig({ servers: { s: { command: ["node", "-e", server], ...settings } } });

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

    it("add labels to what wyco guesses, and replace the effect", async () => {
        const settings = { private: false, defaults: { labels: ["sensitive"], effect: "none" } };
        assert.deepEqual(await connect(settings, [plain, reads]), {
            "s.plain": [["external", "sensitive", "untrusted"], "none"],
            "s.reads": [["sensitive", "untrusted"], "none"],
        });
    });

    it("never lower what the source says about itself", async () => {
        const settings = { private: false, defaults: { labels: [], effect: "none" } };
        assert.deepEqual(await connect(settings, [online, wipes, own]), {
            "s.online": [["external", "untrusted"], "none"],
            "s.wipes": [["external", "untrusted"], "destructive"],
            "s.own": [["untrusted"], "destructive"],
        });
    });

    it("can be stricter than the source", async () => {
        const settings = { private: false, defaults: { effect: "destructive" } };
        assert.deepEqual(await connect(settings, [reads, own]), {
            "s.reads": [["untrusted"], "destructive"],
            "s.own": [["untrusted"], "destructive"],
        });
    });

    it("count a source as private until the user says it is not, unless its author labelled it", async () => {
        const labels = async (settings: object) => {
            const found = await connect(settings, [plain, own]);
            return [found["s.plain"][0], found["s.own"][0]];
        };
        assert.deepEqual(await labels({}), [["external", "sensitive", "untrusted"], ["untrusted"]]);
        assert.deepEqual(await labels({ private: false }), [["external", "untrusted"], ["untrusted"]]);
        assert.deepEqual(await labels({ private: true }), [
            ["external", "sensitive", "untrusted"],
            ["sensitive", "untrusted"],
        ]);
    });

    it("leave the last word to the settings of one tool", async () => {
        const overrides = { plain: { labels: ["untrusted"], effect: "none" } };
        assert.deepEqual(await connect({ private: true, overrides }, [plain]), {
            "s.plain": [["untrusted"], "none"],
        });
    });

    it("make an app that reads and sends mail ask before it sends", () => {
        const tools = ["search_mail", "send_mail"].map((name) => ({ name }));
        const asks = (settings: string) => {
            const gate = new WycoGate();
            gate.registry.loadConfig(parseWycoYaml(`servers:\n  mail:\n    command: ["mail"]\n${settings}`));
            for (const tool of tools) {
                gate.registry.register(mcpToolToDescriptor("mail", tool), async () => [], { labels: [] });
            }

            const uses = tools.map(({ name }) => `mail.${name}`);
            const app = manifest("mailer", { id: uses[0], tier: "full" });
            app.capabilities.push({ id: uses[1], tier: "full", used_by: ["view"] });
            const { capabilities: found } = environmentOf(ApplicationManifestSchema.parse(app), "view", gate.registry);
            return found.find(({ id }) => id === "mail.send_mail")?.asks;
        };
        const both = { mode: "per_invocation", because: ["sensitive", "untrusted"] };
        assert.deepEqual(asks(""), both);
        assert.deepEqual(asks("    private: true"), both);
        assert.deepEqual(asks("    defaults: { labels: ['sensitive'] }"), both);
        // Not private any more, but still written by others
        assert.deepEqual(asks("    private: false"), { mode: "per_invocation", because: ["untrusted"] });
    });
});

describe("an app that can read what others wrote", () => {
    const READS = {
        nothing: [],
        untrusted: ["untrusted"],
        sensitive: ["sensitive"],
        both: ["sensitive", "untrusted"],
    } satisfies Record<string, CapabilityDescriptor["labels"]>;
    const ACTS = {
        change: { effect: "mutating" },
        fire: { effect: "mutating", shape: "fire" },
        destroy: { effect: "destructive" },
        look: { labels: ["external"] },
        send: { labels: ["external"], effect: "mutating" },
    } satisfies Record<string, Partial<CapabilityDescriptor>>;

    /** An app whose program reads one thing, while its view does another. */
    function setup(reads: keyof typeof READS, acts: keyof typeof ACTS, grant: object = {}) {
        const gate = new WycoGate();
        let ran = 0;
        gate.registry.register(capability("news.read", { labels: READS[reads] }), async () => "text");
        gate.registry.register(capability("home.act", ACTS[acts]), async () => ++ran);

        const app = ApplicationManifestSchema.parse({
            ...manifest("app", { id: "home.act", tier: "full", ...grant }),
            capabilities: [
                { id: "home.act", tier: "full", used_by: ["view", "watcher"], ...grant },
                { id: "news.read", tier: "full", used_by: ["watcher"] },
            ],
            components: { view: {}, watcher: { output_schema: { type: "object", properties: {} } } },
        });
        return { gate, app, asks: asksOf(app, gate.registry)["home.act"], ran: () => ran };
    }

    it("asks before every change, and before a read only if private data could leave", () => {
        const asks = (reads: keyof typeof READS) =>
            Object.keys(ACTS).map((acts) => setup(reads, acts as keyof typeof ACTS).asks);
        const [no, yes, typed] = ["none", "per_invocation", "typed_confirm"];
        //                                        change fire destroy look   send
        assert.deepEqual(asks("nothing"), /*   */ [no, no, typed, no, no]);
        assert.deepEqual(asks("untrusted"), /* */ [yes, yes, typed, no, yes]);
        assert.deepEqual(asks("sensitive"), /* */ [no, no, typed, yes, yes]);
        assert.deepEqual(asks("both"), /*      */ [yes, yes, typed, yes, yes]);
    });

    it("counts what an action itself reports back", () => {
        const gate = new WycoGate();
        gate.registry.register(
            capability("chat.post", { labels: ["untrusted"], effect: "mutating" }),
            async () => "a reply",
        );
        const app = ApplicationManifestSchema.parse(manifest("app", { id: "chat.post", tier: "full" }));
        assert.equal(asksOf(app, gate.registry)["chat.post"], "per_invocation");
    });

    it("never asks for less than the app itself wants", () => {
        assert.equal(setup("untrusted", "change", { confirm: "typed_confirm" }).asks, "typed_confirm");
    });

    it("runs a change only once the user allowed it, and never for a program", async () => {
        const { gate, app, ran } = setup("untrusted", "change");
        gate.planApp(app);
        submitStub(gate, "app");
        gate.approveApp("app");
        const callFrom = (component: "view" | "watcher") => ({
            sessionId: gate.openSession("app", component).id,
            capabilityId: "home.act",
            input: {},
        });

        // Nobody is there to answer a program
        const background = await gate.invokeAsApp(callFrom("watcher"));
        assert.equal(background.status, "awaiting_approval");
        assert.equal(background.request_id, undefined);
        const { action, outcome, details } = gate.audit.list().at(-1)!;
        assert.deepEqual([action, outcome, details], ["invoke:home.act", "denied", { reason: "nobody_to_ask" }]);

        const params = callFrom("view");
        const { request_id } = await gate.invokeAsApp(params);
        assert.equal(ran(), 0);
        await gate.decideRequest(request_id!, "confirmation", "approve");
        assert.equal((await gate.invokeAsApp({ ...params, confirmationId: request_id })).status, "ok");
        assert.equal((await gate.invokeAsApp(params)).status, "awaiting_approval");
        assert.equal(ran(), 1);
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

    it("asks for the number of keys, or if there are any, which chosen fields may not show", () => {
        const output_schema = { type: "object" };
        assert.equal(asks("names", "count", { output_schema }), true);
        assert.equal(asks("names", "exists", { output_schema }), true);
        assert.equal(asks("count", "exists", { output_schema }), false);
    });

    it("asks before saying yes or no about a plain value, which counts as 1 either way", () => {
        for (const type of ["boolean", "string", "number", ["string", "null"], undefined]) {
            assert.equal(asks("count", "exists", { output_schema: type ? { type } : {} }), true, String(type));
        }
        assert.equal(asks("count", "exists", { output_schema: { type: ["array", "null"] } }), false);
    });

    it("never goes unasked if it tells apart two values that looked the same before", () => {
        const tiers: Record<string, DisclosureTierSpec> = {
            full: { reduce: "full" },
            count: { reduce: "count" },
            exists: { reduce: "exists" },
        };
        for (const fields of [["a"], ["b"], ["a", "b"], ["a.b"], ["a[]"], ["a[].b"], ["a.b", "a.c"]]) {
            tiers[fields.join()] = { fields };
        }

        const objects = [{}, { a: 1 }, { b: 2 }, { a: 1, b: 2 }, { a: {} }, { a: { b: 1 } }, { a: { b: 1, c: 2 } }];
        const nested = [{ a: [] }, { a: [{ b: 1 }] }, { a: [{ b: 1, c: 2 }] }, { a: [{ c: 2 }] }];
        const items = [...objects, ...nested];
        const outputs: Record<string, unknown[]> = {
            boolean: [true, false],
            number: [0, 1, 2],
            string: ["", "x", "yy"],
            object: items,
            array: [[], ...items.map((item) => [item]), [{ a: 1 }, { a: 2 }]],
        };

        const seen = (value: unknown, tier: string) => JSON.stringify(projectValue(value, tiers[tier]));
        for (const [type, values] of Object.entries(outputs)) {
            const over = { tiers, tier_order: Object.keys(tiers), output_schema: { type } };
            for (const [from, to] of Object.keys(tiers).flatMap((a) => Object.keys(tiers).map((b) => [a, b]))) {
                const showsMore = values.some((one) =>
                    values.some((two) => seen(one, from) === seen(two, from) && seen(one, to) !== seen(two, to)),
                );
                if (showsMore) {
                    assert.equal(asks(from, to, over), true, `${type}: ${from} to ${to}`);
                }
            }
        }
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

        // What the source lists keeps its order, whatever the user adds
        const counted = registry.register(capability("s.issues", { tiers, tier_order: ["count", "full"] }));
        assert.deepEqual(counted.tier_order, ["any", "count", "titles", "full"]);
    });
});

describe("an agent that names no tier", () => {
    const LIST = {
        full: { reduce: "full" },
        names: { fields: ["name", "owner.name"] },
        count: { reduce: "count" },
        exists: { reduce: "exists" },
    } satisfies Record<string, DisclosureTierSpec>;
    const LIST_QUESTION =
        'Name a tier for "notes.list", the narrowest with the fields you need: "full" (everything), ' +
        '"names" (name, owner.name), "count" (how many there are), "exists" (whether there is anything).';

    function gateWithNotes() {
        const registry = new CapabilityRegistry();
        const several = { labels: ["sensitive" as const], tiers: LIST, tier_order: Object.keys(LIST) };
        registry.register(capability("notes.list", several), async () => [{ name: "a" }]);
        registry.register(capability("notes.tags", { tiers: { names: LIST.names }, tier_order: ["names"] }));
        registry.register(capability("notes.find", { tiers: LIST, tier_order: Object.keys(LIST) }));
        return new WycoGate({ registry });
    }

    const plan = (gate: WycoGate, ...grants: object[]) =>
        gate.planApp({
            ...manifest("notes", {}),
            capabilities: grants.map((grant) => ({ used_by: ["view"], ...grant })),
        });

    it("gets the only one there is, whatever its name", () => {
        const planned = plan(gateWithNotes(), { id: "notes.tags" }, { id: "notes.list", tier: "count" });
        assert.deepEqual(planned.manifest.capabilities.map(({ tier }) => tier), ["names", "count"]);
    });

    it("has to choose where there are more, and hears of all of them at once", () => {
        const gate = gateWithNotes();
        const grants = [{ id: "notes.list" }, { id: "notes.tags" }, { id: "notes.fnd" }, { id: "notes.find" }];
        assert.throws(() => plan(gate, ...grants), {
            message: [
                LIST_QUESTION,
                'Capability "notes.fnd" is not registered in the daemon',
                LIST_QUESTION.replace("notes.list", "notes.find"),
            ].join("\n"),
        });
        assert.equal(gate.getApp("notes"), undefined);
    });

    it("still hears what else is wrong with a plan", () => {
        const gate = gateWithNotes();
        for (const wrong of [null, "notes", {}, { capabilities: {} }, { capabilities: [null] }]) {
            assert.throws(() => gate.planApp(wrong), { name: "ZodError" }, JSON.stringify(wrong));
        }
        assert.throws(() => plan(gate, { id: "notes.tags", channel: "agent" }), /Unrecognized key.*channel/);
    });

    it("has to choose for its own calls too, before the user is asked anything", async () => {
        const gate = gateWithNotes();
        const call = (capabilityId: string, tier?: string) =>
            gate.invokeAsAgent({ capabilityId, tier, channel: "agent", input: {}, purpose: "Try" });

        const { code, message } = await call("notes.list");
        assert.deepEqual([code, message], ["INVALID_TIER", LIST_QUESTION]);
        assert.deepEqual(gate.approvals.list(), []);

        assert.equal((await call("notes.list", "count")).status, "awaiting_approval");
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
