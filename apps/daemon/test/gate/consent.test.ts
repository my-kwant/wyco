import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { CapabilityDescriptor, DisclosureTierSpec, Grant } from "@wyco/core";
import {
    CapabilityRegistry,
    DiskUnitStore,
    McpServerManager,
    WycoGate,
    mcpToolToDescriptor,
    parseWycoYaml,
    projectValue,
} from "../../dist/exports.js";
import { asksOf, environmentOf, install, program, view, type Units } from "../helpers.ts";

function capability(id: string, over: Partial<CapabilityDescriptor> = {}): CapabilityDescriptor {
    return {
        id,
        server_id: id.split(".")[0],
        description: id,
        shape: "request",
        labels: [],
        input_schema: { type: "object", properties: {} },
        output_schema: {},
        tiers: { full: { reduce: "full" } },
        tier_order: ["full"],
        attested: true,
        ...over,
    };
}

function configured(yaml: string): CapabilityRegistry {
    const registry = new CapabilityRegistry();
    registry.loadConfig(parseWycoYaml(yaml));
    return registry;
}

describe("limits on input that the user set in wyco.yaml", () => {
    /** Calls `files.read` from a unit that adds its own limits, and tells whether it got through. */
    async function read(userLimits: object, unitLimits: object, input: unknown): Promise<string> {
        const registry = configured(
            `servers: { files: { command: [x], overrides: { read: { input_constraints: ${JSON.stringify(userLimits)} } } } }`,
        );
        const input_schema = {
            type: "object",
            properties: { path: { type: "string" }, tags: { type: "array" }, mode: { type: "string" } },
        };
        registry.register(capability("files.read", { input_schema }), async () => "content");

        const gate = new WycoGate({ registry });
        install(gate, { reader: view({ "files.read": { input_constraints: { ...unitLimits } } }) });
        const sessionId = gate.calls.openSession("reader").id;
        const result = await gate.calls.invokeAsUnit({ sessionId, capabilityId: "files.read", input });
        return result.status === "error" ? (result.code ?? "error") : result.status;
    }

    const limit = (field: string, limits: object) => ({ properties: { [field]: limits } });

    it("hold when a unit sets a looser pattern, enum or const of its own", async () => {
        const media = limit("path", { pattern: "^/media/" });
        assert.equal(await read(media, limit("path", { pattern: ".*" }), { path: "/etc/passwd" }), "INVALID_INPUT");
        assert.equal(await read(media, limit("path", { pattern: ".*" }), { path: "/media/a" }), "ok");

        const safe = limit("mode", { enum: ["read", "list"] });
        assert.equal(await read(safe, limit("mode", { enum: ["read", "write"] }), { mode: "write" }), "INVALID_INPUT");
        assert.equal(await read(safe, limit("mode", { const: "write" }), { mode: "write" }), "INVALID_INPUT");
    });

    it("do not replace the unit's own limits, whatever the keyword", async () => {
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
        gate.planUnits({ units: { agenda: view({ "calendar.events": { input_constraints: { ...limits } } }) } });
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
            return Object.fromEntries(found.map((cap) => [cap.id, [[...cap.labels].sort(), cap.asks_when ?? cap.shape]]));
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
        _meta: { wyco: { id: "s.own", labels: ["untrusted"], shape: "action", asks_when: "always", attested: true } },
    };

    it("add labels to what wyco guesses, and say what a tool does in its place", async () => {
        const settings = { private: false, defaults: { labels: ["sensitive"], shape: "request" } };
        assert.deepEqual(await connect(settings, [plain, reads]), {
            "s.plain": [["external", "sensitive", "untrusted"], "request"],
            "s.reads": [["sensitive", "untrusted"], "request"],
        });
    });

    it("never lower what the source says about itself", async () => {
        const settings = { private: false, defaults: { labels: [], shape: "request", asks_when: "never" } };
        assert.deepEqual(await connect(settings, [online, wipes, own]), {
            "s.online": [["external", "untrusted"], "request"],
            "s.wipes": [["external", "untrusted"], "always"],
            "s.own": [["untrusted"], "always"],
        });
    });

    it("can be stricter than the source", async () => {
        const settings = { private: false, defaults: { shape: "action", asks_when: "always" } };
        assert.deepEqual(await connect(settings, [reads, own]), {
            "s.reads": [["untrusted"], "always"],
            "s.own": [["untrusted"], "always"],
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
        const overrides = { plain: { labels: ["untrusted"], shape: "request" } };
        assert.deepEqual(await connect({ private: true, overrides }, [plain]), {
            "s.plain": [["untrusted"], "request"],
        });
    });

    it("can't be right for a stream, a read that asks, or an action that sends something out and never asks", async () => {
        const set = (overrides: object, tool: object) => connect({ private: false, overrides }, [tool]);
        const follows = { name: "own", _meta: { wyco: { id: "s.own", shape: "stream" } } };
        await assert.rejects(set({ own: { shape: "action" } }, follows), /"s.own" is a stream/);
        await assert.rejects(set({ reads: { asks_when: "always" } }, reads), /"s.reads" only reads/);
        assert.deepEqual(await set({ reads: { shape: "action", asks_when: "never" } }, reads), { "s.reads": [["untrusted"], "never"] });

        await assert.rejects(set({ plain: { asks_when: "never" } }, plain), /"s.plain" sends its input outside/);
        const stays = { plain: { labels: [], asks_when: "never" } };
        assert.deepEqual(await set(stays, plain), { "s.plain": [[], "never"] });
    });

    it("ask about an action that the user says sends something out, even if it never asks by itself", async () => {
        const act = (labels: string[]) => ({ name: "own", _meta: { wyco: { id: "s.own", labels, shape: "action", asks_when: "never" } } });
        assert.deepEqual(await connect({}, [act([])]), { "s.own": [[], "never"] });
        const settings = { defaults: { labels: ["external"] } };
        assert.deepEqual(await connect(settings, [act([])]), { "s.own": [["external"], "tainted"] });
        assert.deepEqual(await connect({}, [act(["external"])]), {}, "a source can't say both");
    });

    it("name the setting that took the place of effect", () => {
        const old = `servers: { nas: { command: ["nas"], overrides: { list: { effect: none } } } }`;
        assert.throws(() => parseWycoYaml(old), /is now asks_when.*set shape: request/);
    });

    it("make a unit that reads and sends mail ask before it sends", () => {
        const tools = ["search_mail", "send_mail"].map((name) => ({ name }));
        const asks = (settings: string) => {
            const gate = new WycoGate();
            gate.registry.loadConfig(parseWycoYaml(`servers:\n  mail:\n    command: ["mail"]\n${settings}`));
            for (const tool of tools) {
                gate.registry.register(mcpToolToDescriptor("mail", tool), async () => [], { labels: [] });
            }

            const { capabilities: found } = environmentOf(
                view({ "mail.search_mail": {}, "mail.send_mail": {} }),
                gate.registry,
            );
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

describe("a unit that can read what others wrote", () => {
    const READS = {
        nothing: [],
        untrusted: ["untrusted"],
        sensitive: ["sensitive"],
        both: ["sensitive", "untrusted"],
    } satisfies Record<string, CapabilityDescriptor["labels"]>;
    const ACTS = {
        change: { shape: "action", asks_when: "tainted" },
        harmless: { shape: "action", asks_when: "never" },
        destroy: { shape: "action", asks_when: "always" },
        look: { labels: ["external"] },
        send: { labels: ["external"], shape: "action", asks_when: "tainted" },
    } satisfies Record<string, Partial<CapabilityDescriptor>>;

    function setup(reads: keyof typeof READS, acts: keyof typeof ACTS, grant: Partial<Grant> = {}) {
        const gate = new WycoGate();
        let ran = 0;
        gate.registry.register(capability("news.read", { labels: READS[reads] }), async () => "text");
        gate.registry.register(capability("home.act", ACTS[acts]), async () => ++ran);
        const uses = { "home.act": grant, "news.read": {} };
        return { gate, uses, asks: asksOf(view(uses), gate.registry)["home.act"], ran: () => ran };
    }

    it("asks by what each action says, and before a read only if private data could leave", () => {
        const asks = (reads: keyof typeof READS) =>
            Object.keys(ACTS).map((acts) => setup(reads, acts as keyof typeof ACTS).asks);
        const [no, yes, typed] = ["none", "per_invocation", "typed_confirm"];
        //                                        change harmless destroy look send
        assert.deepEqual(asks("nothing"), /*   */ [no, no, typed, no, no]);
        assert.deepEqual(asks("untrusted"), /* */ [yes, no, typed, no, yes]);
        assert.deepEqual(asks("sensitive"), /* */ [no, no, typed, yes, yes]);
        assert.deepEqual(asks("both"), /*      */ [yes, no, typed, yes, yes]);
    });

    it("counts what an action itself reports back", () => {
        const gate = new WycoGate();
        gate.registry.register(
            capability("chat.post", { labels: ["untrusted"], shape: "action", asks_when: "tainted" }),
            async () => "a reply",
        );
        assert.equal(asksOf(view({ "chat.post": {} }), gate.registry)["chat.post"], "per_invocation");
    });

    it("never asks for less than the unit itself wants", () => {
        assert.equal(setup("untrusted", "change", { confirm: "typed_confirm" }).asks, "typed_confirm");
    });

    it("runs a change only once the user allowed it, and never for a program", async () => {
        const { gate, uses, ran } = setup("untrusted", "change");
        install(gate, { board: view(uses), watch: program(uses) });
        const callFrom = (unitId: string) => ({
            sessionId: gate.calls.openSession(unitId).id,
            capabilityId: "home.act",
            input: {},
        });

        // Nobody is there to answer a program
        const background = await gate.calls.invokeAsUnit(callFrom("watch"));
        assert.equal(background.status, "awaiting_approval");
        assert.equal(background.request_id, undefined);
        const { action, outcome, details } = gate.audit.list().at(-1)!;
        assert.deepEqual([action, outcome, details], ["invoke:home.act", "denied", { reason: "nobody_to_ask" }]);

        const params = callFrom("board");
        const { request_id } = await gate.calls.invokeAsUnit(params);
        assert.equal(ran(), 0);
        await gate.decideRequest(request_id!, "confirmation", "approve");
        assert.equal((await gate.calls.invokeAsUnit({ ...params, confirmationId: request_id })).status, "ok");
        assert.equal((await gate.calls.invokeAsUnit(params)).status, "awaiting_approval");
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
        const notes = (tier: string): Units => ({ notes: view({ "notes.list": { tier } }) });
        install(gate, notes(from));
        return gate.planUnits({ units: notes(to) }).notes!.requires_reapproval;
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

    const plan = (gate: WycoGate, uses: object) =>
        gate.planUnits({ units: { notes: { purpose: "Show notes", runs: "screen", uses } } }).notes!;

    it("gets the only one there is, whatever its name", () => {
        const planned = plan(gateWithNotes(), { "notes.tags": {}, "notes.list": { tier: "count" } });
        assert.deepEqual(planned.manifest.uses, { "notes.tags": { tier: "names" }, "notes.list": { tier: "count" } });
    });

    it("has to choose where there are more, and hears of all of them at once", () => {
        const gate = gateWithNotes();
        const uses = { "notes.list": {}, "notes.tags": {}, "notes.fnd": {}, "notes.find": {} };
        assert.throws(() => plan(gate, uses), {
            message: [
                `notes: ${LIST_QUESTION}`,
                'Capability "notes.fnd" is not registered in the daemon',
                LIST_QUESTION.replace("notes.list", "notes.find"),
            ].join("\n"),
        });
        assert.equal(gate.getUnit("notes"), undefined);
    });

    it("still hears what else is wrong with a plan", () => {
        const gate = gateWithNotes();
        for (const wrong of [null, "notes", {}, { units: [] }]) {
            assert.throws(() => gate.planUnits(wrong), /^Error: (units: )?(Expected object|Required)/, JSON.stringify(wrong));
        }
        for (const wrong of [null, "notes", {}, { uses: [] }, { uses: { "notes.tags": null } }]) {
            assert.throws(() => gate.planUnits({ units: { notes: wrong } }), { name: "UnitError" }, JSON.stringify(wrong));
        }
        assert.throws(() => plan(gate, { "notes.tags": { channel: "agent" } }), /Unrecognized key.*channel/);
    });

    it("has to choose for its own calls too, before the user is asked anything", async () => {
        const gate = gateWithNotes();
        const call = (capabilityId: string, tier?: string) =>
            gate.calls.invokeAsAgent({ capabilityId, tier, channel: "agent", input: {}, purpose: "Try" });

        const { code, message } = await call("notes.list");
        assert.deepEqual([code, message], ["INVALID_TIER", LIST_QUESTION]);
        assert.deepEqual(gate.approvals.list(), []);

        assert.equal((await call("notes.list", "count")).status, "awaiting_approval");
    });
});

describe("the ID of a unit", () => {
    const plan = (gate: WycoGate, ...ids: string[]) =>
        gate.planUnits({ units: Object.fromEntries(ids.map((id) => [id, view()])) });

    it("can't be taken for that of another, in code or as the name of a folder", (t) => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-ids-"));
        t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
        const open = () => {
            const gate = new WycoGate({ store: new DiskUnitStore(dir) });
            gate.hydrateFromStore();
            return gate;
        };
        install(open(), { "home-nas": view() });

        const gate = open();
        assert.ok(gate.getUnit("home-nas")?.active);
        for (const id of ["Home-NAS", "home_nas", "homeNas"]) {
            assert.throws(() => plan(gate, id), /too close to "home-nas"/, id);
        }
        assert.throws(() => plan(gate, "a-b", "a_b"), /too close/);
    });

    it("is safe as the name of a folder, and is never one of a source's capability", () => {
        const gate = new WycoGate();
        for (const id of ["..", ".hidden", "a b", "é", "a\\b", "a/b", "7", "nas.shares", "x".repeat(65)]) {
            assert.throws(() => plan(gate, id), id);
        }
        for (const id of ["app_nas_control_v1", "home-nas-2", "x".repeat(64)]) {
            assert.doesNotThrow(() => plan(gate, id), id);
        }
    });
});
