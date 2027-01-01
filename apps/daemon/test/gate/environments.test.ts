import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { CapabilityDescriptor, JsonSchema, UnitManifest } from "@wyco/core";
import {
    CapabilityRegistry,
    DiskUnitStore,
    EnvironmentStore,
    SchemaValidator,
    WycoGate,
    environmentId,
    environmentToSave,
    generateDeclarations,
    mcpToolToDescriptor,
    parseWycoYaml,
    projectValue,
    resolveEnvironment,
    type Environment,
} from "../../dist/exports.js";
import { TEXT, connectLight, environmentOf, install, program, submit, view, type Units, type Uses } from "../helpers.ts";

const SHARE = {
    type: "object",
    description: "One share",
    properties: {
        name: { type: "string", description: "Its name" },
        description: { type: "string" },
        usedPct: { type: "number", minimum: 0 },
        owner: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
    },
    required: ["name", "usedPct"],
};

const CAPABILITIES: Record<string, Partial<CapabilityDescriptor>> = {
    "nas.shares": {
        labels: ["sensitive"],
        output_schema: { type: "array", items: SHARE },
        tiers: {
            count: { reduce: "count" },
            names: { fields: ["name", "owner.name"] },
            full: { reduce: "full" },
        },
        tier_order: ["count", "names", "full"],
    },
    "nas.fan": {
        shape: "action",
        asks_when: "tainted",
        input_schema: {
            type: "object",
            description: "What to set",
            properties: { targetC: { type: "integer", minimum: 30, maximum: 80 } },
            required: ["targetC"],
        },
        output_schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
    },
    "nas.metrics": { shape: "stream", output_schema: { type: "number" } },
    "news.latest": { labels: ["external", "untrusted"], output_schema: { type: "string" } },
    "web.search": { labels: ["external"], output_schema: { type: "string" } },
};

const RESULTS: Record<string, unknown> = {
    "nas.shares": [{ name: "media", usedPct: 4, owner: { name: "Zoë", email: "z@example.org" } }],
    "nas.fan": { ok: true },
};

type Capabilities = Record<string, Partial<CapabilityDescriptor>>;

function registryOf(capabilities: Capabilities = CAPABILITIES, yaml = ""): CapabilityRegistry {
    const registry = new CapabilityRegistry();
    if (yaml) {
        registry.loadConfig(parseWycoYaml(yaml));
    }
    for (const [id, over] of Object.entries(capabilities)) {
        registry.register(
            {
                id,
                server_id: id.split(".")[0],
                description: `About ${id}`,
                shape: "request",
                labels: [],
                input_schema: { type: "object", properties: {} },
                output_schema: {},
                tiers: { full: { reduce: "full" } },
                tier_order: ["full"],
                attested: true,
                ...over,
            },
            async () => RESULTS[id] ?? "ok",
        );
    }
    return registry;
}

/** One capability said differently, in a copy of all of them. */
function withChange(id: string, over: Partial<CapabilityDescriptor>): Capabilities {
    return { ...CAPABILITIES, [id]: { ...CAPABILITIES[id], ...over } };
}

const USES: Uses = { "nas.shares": { tier: "names" }, "nas.fan": {} };

const savedId = (manifest: UnitManifest, registry = registryOf()) =>
    environmentId(environmentToSave(environmentOf(manifest, registry)));

/** What units that are planned together may use. */
function together(units: Units, registry = registryOf()): Record<string, Environment> {
    return Object.fromEntries(new WycoGate({ registry }).unitSet(new Map(Object.entries(units))).environments);
}

function useOf(environment: Environment, id: string) {
    const use = environment.capabilities.find((capability) => capability.id === id);
    assert.ok(use, id);
    return use;
}

describe("What an Environment holds (M7.5)", () => {
    it("holds what a unit may use, and only what it receives of that", () => {
        const environment = environmentOf(view(USES), registryOf());
        assert.deepEqual(environment.capabilities.map(({ id }) => id), ["nas.fan", "nas.shares"]);
        const shares = useOf(environment, "nas.shares");
        assert.deepEqual(shares.shows, { fields: ["name", "owner.name"] });
        assert.doesNotMatch(JSON.stringify(shares.output_schema), /usedPct/);
    });

    it("says what another unit returns, with the labels of all that one may read, and not what it uses", () => {
        const watch = program({ "nas.shares": {}, "news.latest": {} });
        const { board } = together({ board: view({ watch: {} }), watch });
        const { source, shape, asks_when, labels, output_schema } = useOf(board!, "watch");
        assert.deepEqual([source, shape, asks_when], ["units", "stream", undefined]);
        assert.deepEqual(labels, ["sensitive", "untrusted"]);
        assert.deepEqual(output_schema, TEXT);
        assert.doesNotMatch(JSON.stringify(board), /nas|news/);
    });

    it("passes labels on through every unit in between", () => {
        const { board } = together({
            board: view({ second: {}, "web.search": {} }),
            second: program({ first: {} }),
            first: program({ "nas.shares": {} }),
        });
        assert.deepEqual(useOf(board!, "second").labels, ["sensitive"]);
        assert.deepEqual(useOf(board!, "web.search").asks, { mode: "per_invocation", because: ["sensitive"] });
    });

    it("says why a call asks, whether the unit reads something itself or through another one", () => {
        const shares = { "nas.shares": {} };
        const news = { "news.latest": {} };
        const asks = (id: string, uses: Uses, isThroughAnother: boolean) => {
            const units: Units = isThroughAnother
                ? { board: view({ [id]: {}, watch: {} }), watch: program(uses) }
                : { board: view({ [id]: {}, ...uses }) };
            return useOf(together(units).board!, id).asks;
        };

        for (const isThroughAnother of [false, true]) {
            const fan = (uses: Uses) => asks("nas.fan", uses, isThroughAnother);
            const search = (uses: Uses) => asks("web.search", uses, isThroughAnother);
            assert.deepEqual(fan({}), { mode: "none", because: [] });
            assert.deepEqual(fan(shares), { mode: "none", because: [] });
            assert.deepEqual(fan(news), { mode: "per_invocation", because: ["untrusted"] });
            assert.deepEqual(search(shares), { mode: "per_invocation", because: ["sensitive"] });
            assert.deepEqual(search({ ...shares, ...news }), { mode: "per_invocation", because: ["sensitive"] });
        }
    });

    it("tells what the source says from what the user set", () => {
        const yaml = `servers:
  nas:
    command: ["nas"]
    overrides:
      shares: { labels: [], tiers: { names: { fields: ["name"] } }, input_constraints: { maxProperties: 0 } }
`;
        const environment = environmentOf(view(USES), registryOf(CAPABILITIES, yaml));
        const { labels, shape, shows, declared, input_limits } = useOf(environment, "nas.shares");
        assert.deepEqual([labels, shape, shows], [[], "request", { fields: ["name"] }]);
        assert.deepEqual(declared, {
            labels: ["sensitive"],
            shape: "request",
            shows: { fields: ["name", "owner.name"] },
        });
        assert.deepEqual(input_limits, { user: { maxProperties: 0 } });
    });

    it("cannot be worked out while something it needs is missing", () => {
        assert.throws(() => environmentOf(view(USES), registryOf({})), /nas\.shares/);
        assert.throws(() => together({ board: view({ watch: {} }) }), /No unit "watch" can be used/);
        const mute = program({}, { output: undefined });
        assert.throws(() => together({ board: view({ mute: {} }), mute }), /No unit "mute" can be used/);
    });

    it("cannot be worked out for units that use each other in a circle", () => {
        const units = { a: program({ b: {} }), b: program({ c: {} }), c: program({ a: {} }) };
        assert.throws(() => together(units), /a uses b uses c uses a/);
        assert.throws(() => together({ a: program({ a: {} }) }), /a uses a/);
    });
});

describe("When two Environments are the same (M7.5)", () => {
    const same = savedId(view(USES));

    it("is not affected by wording, order, or which unit it is", () => {
        const properties = { ...SHARE.properties, name: { description: "Reworded too", type: "string" } };
        const items = { ...SHARE, properties, description: "Reworded", title: "Share", required: ["usedPct", "name"] };
        const reworded = withChange("nas.shares", {
            description: "Say it differently",
            output_schema: { items, type: "array" },
        });
        assert.equal(savedId(view(USES), registryOf(reworded)), same);

        const reordered = Object.fromEntries(Object.entries(USES).reverse());
        assert.equal(savedId(view(reordered, { purpose: "Something else" })), same);

        const { "web.search": _, ...fewer } = CAPABILITIES;
        assert.equal(savedId(view(USES), registryOf(fewer)), same);
    });

    it("is not affected by a field the unit doesn't get", () => {
        const { usedPct: _, ...properties } = SHARE.properties;
        const changed = { type: "array", items: { ...SHARE, properties, required: ["name"] } };
        assert.equal(savedId(view(USES), registryOf(withChange("nas.shares", { output_schema: changed }))), same);
    });

    it("does not take a field called description for wording", () => {
        const all = view({ "nas.shares": {} });
        const { description: _, ...properties } = SHARE.properties;
        const changed = { type: "array", items: { ...SHARE, properties } };
        const registry = registryOf(withChange("nas.shares", { output_schema: changed }));
        assert.notEqual(savedId(all, registry), savedId(all));
    });

    it("is affected by every change of meaning", () => {
        const fan = CAPABILITIES["nas.fan"].input_schema as { properties: object };
        const sources: Record<string, Capabilities> = {
            label: withChange("nas.fan", { labels: ["external"] }),
            asks_when: withChange("nas.fan", { asks_when: "always" }),
            shape: withChange("nas.fan", { shape: "request", asks_when: undefined }),
            input: withChange("nas.fan", { input_schema: { ...fan, properties: {} } }),
            output: withChange("nas.fan", { output_schema: { type: "string" } }),
            tier: withChange("nas.shares", {
                tiers: { ...CAPABILITIES["nas.shares"].tiers, names: { fields: ["name"] } },
            }),
        };
        for (const [change, capabilities] of Object.entries(sources)) {
            assert.notEqual(savedId(view(USES), registryOf(capabilities)), same, change);
        }

        const terms: Uses = {
            confirm: { confirm: "per_invocation" },
            rate: { max_calls_per_minute: 1 },
            limits: { input_constraints: { properties: { targetC: { maximum: 60 } } } },
        };
        for (const [change, term] of Object.entries(terms)) {
            assert.notEqual(savedId(view({ ...USES, "nas.fan": term })), same, change);
        }
        assert.notEqual(savedId(view(USES, { runs: "background" })), same);
        assert.notEqual(savedId(view(USES, { input: TEXT })), same);

        const yaml = `servers: { nas: { command: ["nas"], overrides: { fan: { input_constraints: { maxProperties: 1 } } } } }`;
        assert.notEqual(savedId(view(USES), registryOf(CAPABILITIES, yaml)), same);
    });

    it("is affected by what another unit does only where it matters", () => {
        const board = view({ "nas.fan": {}, watch: {} });
        const boardWith = (watch: UnitManifest) => {
            const environment = resolveEnvironment(board, new WycoGate({ registry: registryOf() }).unitSet(new Map([["watch", watch]])).find);
            return environmentId(environmentToSave(environment));
        };
        const before = boardWith(program({ "nas.metrics": {} }));
        assert.equal(boardWith(program({ "nas.metrics": { max_calls_per_minute: 1 } })), before);
        // The view can change something, so untrusted input from anywhere makes that ask
        assert.notEqual(boardWith(program({ "news.latest": {} })), before);
    });
});

const withoutComments = (dts: string) => dts.replace(/ *\/\*\*.*?\*\/\n/gs, "");

describe("What is saved, and what a source says (M7.5)", () => {
    const VALUES = [
        undefined,
        null,
        "text",
        7,
        [],
        {},
        [{ name: "media", usedPct: 4, owner: { name: "Zoë", email: "z@example.org" } }, { usedPct: 1 }],
        { ok: true, extra: 1 },
    ];
    const INPUTS = [{}, { targetC: 20 }, { targetC: 50 }, { targetC: 70 }, { targetC: "50" }, null];

    const UNITS: Record<string, Uses> = {
        reads: { "nas.shares": { tier: "names" } },
        counts: { "nas.shares": { tier: "count" }, "nas.metrics": {} },
        "is limited": {
            "nas.fan": {
                max_calls_per_minute: 3,
                input_constraints: { properties: { targetC: { maximum: 60 } } },
            },
        },
        "uses everything": Object.fromEntries(Object.keys(CAPABILITIES).map((id) => [id, {}])),
        "asks more often than it has to": { "nas.fan": { confirm: "typed_confirm" }, "web.search": {} },
    };
    const SETTINGS = {
        plain: "",
        set: `servers:
  nas:
    command: ["nas"]
    defaults: { labels: ["untrusted"] }
    overrides:
      fan: { asks_when: always, input_constraints: { properties: { targetC: { minimum: 40 } } } }
  web: { command: ["web"], private: true }
`,
    };

    it("say of a read that answers once that it does, and not of a stream or a change", () => {
        const registry = registryOf();
        const answersOnce = (id: string) => /Answers once/.test(generateDeclarations(environmentOf(view({ [id]: {} }), registry)));
        assert.ok(answersOnce("nas.shares"));
        assert.ok(!answersOnce("nas.metrics"));
        assert.ok(!answersOnce("nas.fan"));
    });

    it("say beside what sets and reads the light what else can change it", () => {
        const gate = new WycoGate();
        connectLight(gate);
        const typesOf = (runs: string, uses: object) =>
            gate.planUnits({ units: { lamp: { purpose: "Test", runs, uses } } }).lamp!.declarations;
        const useInControl = /use inControl\(\) instead/;
        const goesBack = /don't put it back yourself/;
        const view = typesOf("screen", { "lighting.color": {}, "lighting.state": {} });
        assert.match(view, useInControl);
        assert.doesNotMatch(view, goesBack, "what the user pressed in a view stays");
        assert.match(typesOf("background", { "lighting.color": {} }), goesBack);
        assert.doesNotMatch(typesOf("screen", { "lighting.state": {} }), useInControl, "it isn't there");
    });

    for (const [settings, yaml] of Object.entries(SETTINGS)) {
        for (const [name, uses] of Object.entries(UNITS)) {
            it(`mean the same for a unit that ${name}, with ${settings} sources`, () => {
                const registry = registryOf(CAPABILITIES, yaml);
                const manifest = view(uses, { input: TEXT });
                const validator = new SchemaValidator();

                const described = environmentOf(manifest, registry);
                const saved = JSON.parse(JSON.stringify(environmentToSave(described))) as Environment;
                assert.equal(
                    withoutComments(generateDeclarations({ ...saved, devices: [] })),
                    withoutComments(generateDeclarations(described)),
                );
                assert.deepEqual(saved.capabilities.map(({ id }) => id), Object.keys(uses).sort());

                for (const [id, grant] of Object.entries(manifest.uses)) {
                    const { descriptor, inputConstraints } = registry.get(id)!;
                    const use = useOf(saved, id);
                    for (const value of VALUES) {
                        assert.deepEqual(
                            projectValue(value, use.shows),
                            projectValue(value, descriptor.tiers[grant.tier]),
                        );
                    }
                    for (const input of INPUTS) {
                        const { user, unit } = use.input_limits;
                        assert.deepEqual(
                            validator.validateInput(use.input_schema, input, user, unit),
                            validator.validateInput(descriptor.input_schema, input, inputConstraints, grant.input_constraints),
                        );
                    }
                }
            });
        }
    }
});

function setup(t: TestContext, capabilities?: Capabilities) {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-environments-"));
    t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
    return { stateDir, folder: path.join(stateDir, "environments"), ...open(stateDir, capabilities) };
}

function open(stateDir: string, capabilities?: Capabilities, yaml?: string) {
    const gate = new WycoGate({ store: new DiskUnitStore(stateDir), registry: registryOf(capabilities, yaml) });
    gate.hydrateFromStore();
    const add = (id: string, manifest: UnitManifest) =>
        environmentId(install(gate, { [id]: manifest })[id]!.revision.access);
    return { gate, add };
}

describe("Saving Environments with an update (M7.5)", () => {
    it("saves one for each unit, and uses it again for the next update and other units", (t) => {
        const { gate, folder, add } = setup(t);
        const id = savedId(view(USES));
        assert.equal(add("board", view(USES)), id);
        assert.equal(add("board", view(USES, { purpose: "Something else" })), id);
        assert.equal(add("other", view(USES)), id);
        assert.equal(fs.readdirSync(folder).length, 1);

        // Sharing a record is not sharing an approval
        assert.equal(submit(gate, { third: view(USES) }).third!.status, "awaiting_approval");
    });

    it("finds them again after a restart", (t) => {
        const { stateDir, add } = setup(t);
        add("board", view(USES));
        const { gate } = open(stateDir);
        const expected = environmentToSave(environmentOf(view(USES), registryOf()));
        assert.deepEqual(gate.getUnit("board")!.active?.access, JSON.parse(JSON.stringify(expected)));
    });

    it("notices a record that was changed or lost, and never makes up another", (t) => {
        const logged = t.mock.method(console, "error", () => {});
        const { stateDir, folder, add } = setup(t);
        const file = path.join(folder, `${add("board", view(USES))}.json`);
        const damage: Record<string, () => void> = {
            changed: () => fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace('"tainted"', '"never"')),
            lost: () => fs.rmSync(file),
        };
        // Not what was approved, so it can't be worked out again
        const changed = withChange("nas.shares", { labels: [] });

        for (const [name, harm] of Object.entries(damage)) {
            harm();
            const { gate } = open(stateDir, changed);
            assert.equal(gate.getUnit("board")!.active, null, name);
            assert.throws(() => gate.calls.openSession("board"), /no approved version/, name);
            assert.match(String(logged.mock.calls.at(-1)!.arguments[0]), /can't run "board"/, name);

            // The very same content is no guess: its digest is the ID
            assert.ok(open(stateDir).gate.getUnit("board")!.active, name);
        }
        assert.throws(() => new EnvironmentStore(stateDir).get("../agent-token"), /not the ID/);
    });

    it("is part of what a revision's digest covers", (t) => {
        t.mock.method(console, "error", () => {});
        const { stateDir, gate, add } = setup(t);
        const other = add("other", view());
        add("board", view(USES));
        const { id } = gate.getUnit("board")!.active!;
        const file = path.join(stateDir, "units", "board", "revisions", id, "revision.json");
        const saved = JSON.parse(fs.readFileSync(file, "utf8"));

        const { environment: _, ...without } = saved;
        for (const altered of [without, { ...saved, environment: other }]) {
            fs.writeFileSync(file, JSON.stringify(altered));
            assert.equal(open(stateDir).gate.getUnit("board"), undefined);
        }

        fs.writeFileSync(file, JSON.stringify(saved));
        assert.ok(open(stateDir).gate.getUnit("board")?.active);
    });
});

describe("Calls go by what was approved (M7.5)", () => {
    const READS_AND_SENDS: Uses = {
        "nas.shares": { tier: "names" },
        "nas.fan": {},
        "web.search": {},
    };
    const SHOWN = [{ name: "media", owner: { name: "Zoë" } }];

    /** Installs a unit, and starts wyco again with sources and settings that may differ. */
    function after(t: TestContext, capabilities: Capabilities, yaml?: string, uses = READS_AND_SENDS, before?: string) {
        const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-approved-"));
        t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
        open(stateDir, CAPABILITIES, before).add("board", view(uses));

        const { gate } = open(stateDir, capabilities, yaml);
        const call = async (id: string, input: object = {}) => {
            const sessionId = gate.calls.openSession("board").id;
            const result = await gate.calls.invokeAsUnit({ sessionId, capabilityId: id, input });
            return result.signal?.value ?? result.required_confirmation ?? result.code;
        };
        /** Why the same unit with new code would need a decision. */
        const reasons = () => submit(gate, { board: view(uses) }, "// new").board!.reasons;
        return { gate, call, reasons };
    }

    const tiers = (names: string[]) => ({ tiers: { ...CAPABILITIES["nas.shares"].tiers, names: { fields: names } } });

    it("passes on the approved fields, whatever the source now calls by that name", async (t) => {
        const more = after(t, withChange("nas.shares", tiers(["name", "owner"])));
        assert.deepEqual(await more.call("nas.shares"), SHOWN);
        assert.deepEqual(more.reasons(), ['The tier "names" of "nas.shares" shows more now']);

        const less = after(t, withChange("nas.shares", tiers(["name"])));
        assert.deepEqual(await less.call("nas.shares"), SHOWN);
        assert.deepEqual(less.reasons(), []);

        const gone = after(t, withChange("nas.shares", { tiers: { all: { reduce: "full" } }, tier_order: ["all"] }));
        assert.deepEqual(await gone.call("nas.shares"), SHOWN);
    });

    it("keeps a protection that the source no longer asks for, also through an update", async (t) => {
        const unlabelled = after(t, withChange("nas.shares", { labels: [] }));
        assert.equal(await unlabelled.call("web.search"), "per_invocation");
        assert.deepEqual(unlabelled.reasons(), ['"nas.shares" no longer counts as returning private data']);
        assert.equal(await unlabelled.call("web.search"), "per_invocation", "it only waits");

        const grants = { "nas.fan": {}, "news.latest": {} };
        const harmless = after(t, withChange("nas.fan", { asks_when: "never" }), undefined, grants);
        assert.equal(await harmless.call("nas.fan", { targetC: 50 }), "per_invocation");
        assert.deepEqual(harmless.reasons(), [
            'When "nas.fan" asks you: never. Before: if text from outside could be behind it',
        ]);
    });

    it("asks before an update takes over what the source has become stricter about", (t) => {
        const stricter = after(t, withChange("nas.fan", { shape: "action", asks_when: "always" }));
        assert.deepEqual(stricter.reasons(), [
            'When "nas.fan" asks you: every time. Before: if text from outside could be behind it',
        ]);

        const labels = { "nas.shares": { tier: "names" }, "nas.metrics": {} };
        const sends = after(t, withChange("nas.metrics", { labels: ["external"] }), undefined, labels);
        assert.deepEqual(sends.reasons(), ['"nas.metrics" now counts as sending its input outside this computer']);
    });

    it("notices a source that only takes away what wyco had guessed", async (t) => {
        const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-guess-"));
        t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
        const start = (tool: Omit<Parameters<typeof mcpToolToDescriptor>[1], "name">) => {
            const gate = new WycoGate({ store: new DiskUnitStore(stateDir) });
            // Neither tool declares a label or what it does, so what they declare is the same
            gate.registry.register(mcpToolToDescriptor("mail", { name: "find", ...tool }), async () => "ok", { labels: [] });
            gate.hydrateFromStore();
            return gate;
        };
        const board = view({ "mail.find": {} });
        install(start({}), { board });

        for (const tool of [{ _meta: { wyco: {} } }, { annotations: { openWorldHint: false } }]) {
            const gate = start(tool);
            const sessionId = gate.calls.openSession("board").id;
            const { required_confirmation: asks } = await gate.calls.invokeAsUnit({ sessionId, capabilityId: "mail.find", input: {} });
            assert.equal(asks, "per_invocation", JSON.stringify(tool));
            assert.ok(gate.planUnits({ units: { board } }).board!.requires_reapproval, JSON.stringify(tool));
        }
    });

    describe("with the user's settings of today", () => {
        const nas = (settings: string) => `servers: { nas: { command: ["nas"], ${settings} } }`;
        const OPEN = nas("overrides: { shares: { labels: [] } }");
        const PRIVATE = nas("private: true");

        it("applies them in either direction, and asks nothing because of them", async (t) => {
            const loosened = after(t, CAPABILITIES, OPEN);
            assert.equal(await loosened.call("web.search"), "ok");
            assert.deepEqual(loosened.reasons(), []);

            const undone = after(t, CAPABILITIES, "", READS_AND_SENDS, OPEN);
            assert.equal(await undone.call("web.search"), "per_invocation");
            assert.deepEqual(undone.reasons(), []);

            const fan = { "nas.fan": {}, "web.search": {} };
            const tightened = after(t, CAPABILITIES, PRIVATE, fan);
            assert.equal(await tightened.call("web.search"), "per_invocation");
            const relaxed = after(t, CAPABILITIES, "", fan, PRIVATE);
            assert.equal(await relaxed.call("web.search"), "ok");
            assert.deepEqual(relaxed.reasons(), []);
        });

        it("applies them to tiers and input too", async (t) => {
            const settings = nas(
                `overrides: { shares: { tiers: { names: { fields: ["name"] } } }, fan: { input_constraints: { properties: { targetC: { maximum: 60 } } } } }`,
            );
            const now = after(t, CAPABILITIES, settings);
            assert.deepEqual(await now.call("nas.shares"), [{ name: "media" }]);
            assert.equal(await now.call("nas.fan", { targetC: 70 }), "INVALID_INPUT");
            assert.deepEqual(await now.call("nas.fan", { targetC: 50 }), { ok: true });

            const later = after(t, CAPABILITIES, "", READS_AND_SENDS, settings);
            assert.deepEqual(await later.call("nas.shares"), SHOWN);
            assert.deepEqual(await later.call("nas.fan", { targetC: 70 }), { ok: true });
        });

        it("does not hold them against the source, when they make something else of a tier", async (t) => {
            const counts = nas("overrides: { shares: { tiers: { names: { reduce: count } } } }");
            assert.deepEqual(await after(t, CAPABILITIES, counts).call("nas.shares"), { count: 1 });
            const undone = after(t, CAPABILITIES, "", READS_AND_SENDS, counts);
            assert.deepEqual(await undone.call("nas.shares"), SHOWN);
        });

        it("does not let a source that changes at the same time profit from them", async (t) => {
            const both = after(
                t,
                withChange("nas.shares", { labels: [], ...tiers(["name", "owner"]) }),
                nas("defaults: { shape: request }"),
            );
            assert.equal(await both.call("web.search"), "per_invocation");
            assert.deepEqual(await both.call("nas.shares"), SHOWN);
        });
    });

    it("goes on asking while the private source is not connected", async (t) => {
        const others = Object.entries(CAPABILITIES).filter(([id]) => !id.startsWith("nas."));
        const { gate, call } = after(t, Object.fromEntries(others));
        assert.equal(await call("web.search"), "per_invocation");
        assert.equal(await call("nas.shares"), "CAPABILITY_NOT_FOUND");
        assert.deepEqual(gate.accessInForce(gate.getUnit("board")!.active!).get("nas.shares")?.labels, ["sensitive"]);
    });

    it("asks before an update uses a capability that works in another way, or has another source", (t) => {
        const stream = after(t, withChange("nas.shares", { shape: "stream" }));
        assert.deepEqual(stream.reasons(), ['"nas.shares" is a stream now, and was a request']);

        const other = after(t, withChange("nas.shares", { server_id: "other" }));
        assert.match(other.reasons().join(), /comes from "other" now, and not from "nas"/);
    });

    it("checks input against what was approved, and what the source accepts now", async (t) => {
        const input = (properties: object, required: string[]) =>
            withChange("nas.fan", { input_schema: { type: "object", properties, required } });

        const wider = after(t, input({ targetC: { type: "integer" } }, ["targetC"]));
        assert.equal(await wider.call("nas.fan", { targetC: 200 }), "INVALID_INPUT");
        assert.deepEqual(await wider.call("nas.fan", { targetC: 50 }), { ok: true });
        assert.deepEqual(wider.reasons(), ['"nas.fan" takes other input now']);
        assert.equal(await wider.call("nas.fan", { targetC: 200 }), "INVALID_INPUT", "it only waits");

        const needsMore = after(t, input({ targetC: { type: "integer" }, room: {} }, ["targetC", "room"]));
        assert.equal(await needsMore.call("nas.fan", { targetC: 50 }), "INVALID_INPUT");
    });

    it("lets a source take other input without a question if the call changes nothing", (t) => {
        const input_schema = { type: "object", properties: { q: { type: "string" }, page: { type: "integer" } } };
        assert.deepEqual(after(t, withChange("web.search", { input_schema })).reasons(), []);
    });

    it("shows the user what it enforces, and takes no answer for something else", (t) => {
        const digest = (capabilities: Capabilities) => {
            const { gate } = after(t, CAPABILITIES);
            submit(gate, { board: view({ ...READS_AND_SENDS, "news.latest": {} }) });
            const unit = gate.getUnit("board")!;
            const shown = gate.reviewOf(unit.id).digest;
            for (const [id, over] of Object.entries(capabilities)) {
                gate.registry.register({ ...gate.registry.get(id)!.descriptor, ...over }, async () => "ok");
            }
            return { before: shown, now: gate.reviewOf(unit.id).digest, gate };
        };

        const unchanged = digest({ "nas.fan": { description: "New words" } });
        assert.equal(unchanged.now, unchanged.before);
        const { before, now, gate } = digest({ "nas.fan": { shape: "action", asks_when: "always" } });
        assert.notEqual(now, before);
        assert.throws(() => gate.approveUnit("board", before), /changed since it was displayed/);
    });
});
