import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import {
    ApplicationManifestSchema,
    grantsOf,
    type ApplicationManifest,
    type CapabilityDescriptor,
    type ComponentName,
    type JsonSchema,
} from "@wyco/core";
import {
    CapabilityRegistry,
    DiskAppStore,
    EnvironmentStore,
    SchemaValidator,
    WycoGate,
    environmentId,
    environmentToSave,
    generateComponentEnvironment,
    mcpToolToDescriptor,
    parseWycoYaml,
    projectValue,
    resolveEnvironments,
    type DescribedEnvironment,
    type Environment,
} from "../../dist/exports.js";
import { submitStub } from "../helpers.ts";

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
        effect: "mutating",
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
                effect: "none",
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

const OUTPUT = { type: "object", properties: { text: { type: "string" } }, additionalProperties: false };

type Grants = Record<string, object>;

const GRANTS: Grants = {
    "nas.shares": { tier: "names", used_by: ["view", "watcher"] },
    "nas.fan": { used_by: ["view"] },
    "nas.metrics": { used_by: ["watcher"] },
};

function manifestOf(grants: Grants = GRANTS, over: object = {}): ApplicationManifest {
    return ApplicationManifestSchema.parse({
        id: "app",
        name: "App",
        version: "1.0.0",
        purpose: "Try out environments",
        capabilities: Object.entries(grants).map(([id, grant]) => ({ id, ...grant })),
        components: { view: { allowed_streams: ["watcher"] }, watcher: { output_schema: OUTPUT } },
        ...over,
    });
}

const savedId = (environment: DescribedEnvironment) => environmentId(environmentToSave(environment));

function idsOf(manifest: ApplicationManifest, registry = registryOf()): Record<ComponentName, string> {
    const { view, watcher } = resolveEnvironments(manifest, registry);
    return { view: savedId(view!), watcher: savedId(watcher!) };
}

function useOf(environment: Environment | undefined, id: string) {
    const use = environment?.capabilities.find((capability) => capability.id === id);
    assert.ok(use, id);
    return use;
}

describe("What an Environment holds (M7.5)", () => {
    it("holds what one component may use, and nothing that only the other may", () => {
        const { view, watcher } = resolveEnvironments(manifestOf(), registryOf());
        assert.deepEqual(view!.capabilities.map(({ id }) => id), ["nas.fan", "nas.shares"]);
        assert.deepEqual(watcher!.capabilities.map(({ id }) => id), ["nas.metrics", "nas.shares"]);
    });

    it("holds only what the component receives, not what the source could give", () => {
        const { view } = resolveEnvironments(manifestOf(), registryOf());
        const shares = useOf(view, "nas.shares");
        assert.deepEqual(shares.shows, { fields: ["name", "owner.name"] });
        assert.doesNotMatch(JSON.stringify(shares.output_schema), /usedPct/);
    });

    it("says what reaches a view through its program, with the labels of all the program may read", () => {
        const grants = { ...GRANTS, "news.latest": { used_by: ["watcher"] } };
        const { view, watcher } = resolveEnvironments(manifestOf(grants), registryOf());
        assert.deepEqual(view!.streams, [
            { id: "watcher", schema: OUTPUT, labels: ["sensitive", "untrusted"] },
        ]);
        assert.deepEqual(watcher!.output_schema, OUTPUT);
        assert.deepEqual(watcher!.streams, []);
    });

    it("says why a call asks, without naming what the other component reads", () => {
        const asks = (grants: Grants, id: string) =>
            useOf(resolveEnvironments(manifestOf(grants), registryOf()).view, id).asks;
        const fan = { "nas.fan": { used_by: ["view"] } };
        const news = { "news.latest": { used_by: ["watcher"] } };
        const search = { "web.search": { used_by: ["view"] } };
        const shares = { "nas.shares": { used_by: ["watcher"] } };

        assert.deepEqual(asks(fan, "nas.fan"), { mode: "none", because: [] });
        assert.deepEqual(asks({ ...fan, ...shares }, "nas.fan"), { mode: "none", because: [] });
        assert.deepEqual(asks({ ...fan, ...news }, "nas.fan"), { mode: "per_invocation", because: ["untrusted"] });
        assert.deepEqual(asks({ ...search, ...shares }, "web.search"), {
            mode: "per_invocation",
            because: ["sensitive"],
        });
        assert.deepEqual(asks({ ...search, ...shares, ...news }, "web.search"), {
            mode: "typed_confirm",
            because: ["sensitive", "untrusted"],
        });
        const { view } = resolveEnvironments(manifestOf({ ...fan, ...news }), registryOf());
        assert.doesNotMatch(JSON.stringify(view), /news/);
    });

    it("tells what the source says from what the user set", () => {
        const yaml = `servers:
  nas:
    command: ["nas"]
    overrides:
      shares: { labels: [], tiers: { names: { fields: ["name"] } }, input_constraints: { maxProperties: 0 } }
`;
        const { view } = resolveEnvironments(manifestOf(), registryOf(CAPABILITIES, yaml));
        const { labels, effect, shows, declared, input_limits } = useOf(view, "nas.shares");
        assert.deepEqual([labels, effect, shows], [[], "none", { fields: ["name"] }]);
        assert.deepEqual(declared, {
            labels: ["sensitive"],
            effect: "none",
            shows: { fields: ["name", "owner.name"] },
        });
        assert.deepEqual(input_limits, { user: { maxProperties: 0 } });
    });

    it("cannot be worked out while something it needs is missing", () => {
        assert.throws(() => resolveEnvironments(manifestOf(), registryOf({})), /nas\.shares/);
    });
});

describe("When two Environments are the same (M7.5)", () => {
    const same = idsOf(manifestOf());

    it("is not affected by wording, order, or anything else in the app", () => {
        const properties = { ...SHARE.properties, name: { description: "Reworded too", type: "string" } };
        const items = { ...SHARE, properties, description: "Reworded", title: "Share", required: ["usedPct", "name"] };
        const reworded = withChange("nas.shares", {
            description: "Say it differently",
            output_schema: { items, type: "array" },
        });
        assert.deepEqual(idsOf(manifestOf(), registryOf(reworded)), same);

        const reordered = Object.fromEntries(Object.entries(GRANTS).reverse());
        const renamed = { id: "other", name: "Other", version: "9.0.0", purpose: "Something else" };
        assert.deepEqual(idsOf(manifestOf(reordered, renamed)), same);

        const { "web.search": _, ...fewer } = CAPABILITIES;
        assert.deepEqual(idsOf(manifestOf(), registryOf(fewer)), same);
    });

    it("is not affected by a field the app doesn't get", () => {
        const { usedPct: _, ...properties } = SHARE.properties;
        const changed = { type: "array", items: { ...SHARE, properties, required: ["name"] } };
        assert.deepEqual(idsOf(manifestOf(), registryOf(withChange("nas.shares", { output_schema: changed }))), same);
    });

    it("does not take a field called description for wording", () => {
        const grants = { ...GRANTS, "nas.shares": { tier: "full", used_by: ["view", "watcher"] } };
        const { description: _, ...properties } = SHARE.properties;
        const changed = { type: "array", items: { ...SHARE, properties } };
        const registry = registryOf(withChange("nas.shares", { output_schema: changed }));
        assert.notDeepEqual(idsOf(manifestOf(grants), registry), idsOf(manifestOf(grants)));
    });

    it("is affected by every change of meaning", () => {
        const fan = CAPABILITIES["nas.fan"].input_schema as { properties: object };
        const sources: Record<string, Capabilities> = {
            label: withChange("nas.fan", { labels: ["external"] }),
            effect: withChange("nas.fan", { effect: "destructive" }),
            shape: withChange("nas.fan", { shape: "fire" }),
            input: withChange("nas.fan", { input_schema: { ...fan, properties: {} } }),
            output: withChange("nas.fan", { output_schema: { type: "string" } }),
            tier: withChange("nas.shares", {
                tiers: { ...CAPABILITIES["nas.shares"].tiers, names: { fields: ["name"] } },
            }),
        };
        for (const [change, capabilities] of Object.entries(sources)) {
            assert.notEqual(idsOf(manifestOf(), registryOf(capabilities)).view, same.view, change);
        }

        const terms: Record<string, object> = {
            confirm: { confirm: "per_invocation" },
            rate: { max_calls_per_minute: 1 },
            limits: { input_constraints: { properties: { targetC: { maximum: 60 } } } },
        };
        for (const [change, term] of Object.entries(terms)) {
            const grants = { ...GRANTS, "nas.fan": { used_by: ["view"], ...term } };
            assert.notEqual(idsOf(manifestOf(grants)).view, same.view, change);
            assert.equal(idsOf(manifestOf(grants)).watcher, same.watcher, change);
        }

        const yaml = `servers: { nas: { command: ["nas"], overrides: { fan: { input_constraints: { maxProperties: 1 } } } } }`;
        assert.notEqual(idsOf(manifestOf(), registryOf(CAPABILITIES, yaml)).view, same.view);
    });

    it("is affected by what the other component does only where it matters", () => {
        // The view can change something, so untrusted input anywhere makes that ask
        const news = manifestOf({ ...GRANTS, "news.latest": { used_by: ["watcher"] } });
        assert.notEqual(idsOf(news).view, same.view);

        const lessForProgram = { ...GRANTS, "nas.metrics": { max_calls_per_minute: 1, used_by: ["watcher"] } };
        assert.equal(idsOf(manifestOf(lessForProgram)).view, same.view);
        assert.notEqual(idsOf(manifestOf(lessForProgram)).watcher, same.watcher);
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

    const APPS: Record<string, Grants> = {
        reads: { "nas.shares": { tier: "names", used_by: ["view", "watcher"] } },
        counts: { "nas.shares": { tier: "count", used_by: ["view"] }, "nas.metrics": { used_by: ["watcher"] } },
        "is limited": {
            "nas.fan": {
                used_by: ["view", "watcher"],
                max_calls_per_minute: 3,
                input_constraints: { properties: { targetC: { maximum: 60 } } },
            },
        },
        "uses everything": Object.fromEntries(Object.keys(CAPABILITIES).map((id) => [id, { used_by: ["view", "watcher"] }])),
        "gives its parts different access": {
            "nas.fan": { confirm: "typed_confirm", used_by: ["view"] },
            "news.latest": { used_by: ["watcher"] },
            "web.search": { used_by: ["view"] },
            "nas.shares": { tier: "full", used_by: ["watcher"] },
        },
    };
    const SETTINGS = {
        plain: "",
        set: `servers:
  nas:
    command: ["nas"]
    defaults: { labels: ["untrusted"] }
    overrides:
      fan: { effect: destructive, input_constraints: { properties: { targetC: { minimum: 40 } } } }
  web: { command: ["web"], private: true }
`,
    };

    for (const [settings, yaml] of Object.entries(SETTINGS)) {
        for (const [name, grants] of Object.entries(APPS)) {
            it(`mean the same for an app that ${name}, with ${settings} sources`, () => {
                const registry = registryOf(CAPABILITIES, yaml);
                const manifest = manifestOf(grants);
                const validator = new SchemaValidator();

                for (const [component, described] of Object.entries(resolveEnvironments(manifest, registry))) {
                    const saved = JSON.parse(JSON.stringify(environmentToSave(described))) as Environment;
                    assert.equal(
                        withoutComments(generateComponentEnvironment(saved).dts),
                        withoutComments(generateComponentEnvironment(described).dts),
                    );

                    const allowed = grantsOf(manifest, component as ComponentName);
                    assert.deepEqual(
                        saved.capabilities.map(({ id }) => id),
                        allowed.map(({ id }) => id).sort(),
                    );
                    for (const grant of allowed) {
                        const { descriptor, inputConstraints } = registry.get(grant.id)!;
                        const use = useOf(saved, grant.id);
                        for (const value of VALUES) {
                            assert.deepEqual(
                                projectValue(value, use.shows),
                                projectValue(value, descriptor.tiers[grant.tier]),
                            );
                        }
                        for (const input of INPUTS) {
                            const { user, app } = use.input_limits;
                            assert.deepEqual(
                                validator.validateInput(use.input_schema, input, user, app),
                                validator.validateInput(descriptor.input_schema, input, inputConstraints, grant.input_constraints),
                            );
                        }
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
    const gate = new WycoGate({ store: new DiskAppStore(stateDir), registry: registryOf(capabilities, yaml) });
    gate.hydrateFromStore();
    const submit = (manifest: ApplicationManifest) => {
        gate.planApp(manifest);
        const result = submitStub(gate, manifest.id);
        if (result.status === "awaiting_approval") {
            gate.approveApp(manifest.id);
        }
        const { view, watcher } = result.revision.access;
        return { view: environmentId(view), watcher: environmentId(watcher) };
    };
    return { gate, submit };
}

describe("Saving Environments with an update (M7.5)", () => {
    it("saves one for each component, and uses it again for the next update and other apps", (t) => {
        const { gate, folder, submit } = setup(t);
        const first = submit(manifestOf());
        const ids = idsOf(manifestOf());
        assert.deepEqual(first, ids);

        assert.deepEqual(submit(manifestOf(GRANTS, { version: "1.1.0" })), ids);
        assert.deepEqual(submit(manifestOf(GRANTS, { id: "other" })), ids);
        assert.equal(fs.readdirSync(folder).length, 2);

        // Sharing a record is not sharing an approval
        gate.planApp(manifestOf(GRANTS, { id: "third" }));
        assert.equal(submitStub(gate, "third").status, "awaiting_approval");
    });

    it("finds them again after a restart", (t) => {
        const { stateDir, submit } = setup(t);
        submit(manifestOf());
        const { gate } = open(stateDir);
        const expected = environmentToSave(resolveEnvironments(manifestOf(), registryOf()).view!);
        assert.deepEqual(gate.getApp("app")!.active?.access.view, JSON.parse(JSON.stringify(expected)));
    });

    it("notices a record that was changed or lost, and never makes up another", (t) => {
        const logged = t.mock.method(console, "error", () => {});
        const { stateDir, folder, submit } = setup(t);
        const { view, watcher } = submit(manifestOf());
        const damage: Record<string, () => void> = {
            changed: () => {
                const file = path.join(folder, `${view}.json`);
                fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace('"mutating"', '"none"'));
            },
            lost: () => fs.rmSync(path.join(folder, `${watcher}.json`)),
        };
        // Not what was approved, so it can't be worked out again
        const changed = withChange("nas.shares", { labels: [] });

        for (const [name, harm] of Object.entries(damage)) {
            harm();
            const { gate } = open(stateDir, changed);
            assert.equal(gate.getApp("app")!.active, null, name);
            assert.throws(() => gate.openSession("app", "view"), /no approved view/, name);
            assert.match(String(logged.mock.calls.at(-1)!.arguments[0]), /can't run "app"/, name);

            // The very same content is no guess: its digest is the ID
            assert.ok(open(stateDir).gate.getApp("app")!.active, name);
        }
        assert.throws(() => new EnvironmentStore(stateDir).get("../agent-token"), /not the ID/);
    });

    it("is part of what a revision's digest covers", (t) => {
        t.mock.method(console, "error", () => {});
        const { stateDir, gate, submit } = setup(t);
        submit(manifestOf());
        const { id } = gate.getApp("app")!.active!;
        const file = path.join(stateDir, "apps", "app", "revisions", id, "revision.json");
        const saved = JSON.parse(fs.readFileSync(file, "utf8"));

        const { environments: _, ...without } = saved;
        const swapped = { ...saved, environments: { ...saved.environments, view: saved.environments.watcher } };
        for (const altered of [without, swapped]) {
            fs.writeFileSync(file, JSON.stringify(altered));
            assert.equal(open(stateDir).gate.getApp("app"), undefined);
        }

        fs.writeFileSync(file, JSON.stringify(saved));
        assert.ok(open(stateDir).gate.getApp("app")?.active);
    });
});

describe("Access that is no longer what was approved (M7.5)", () => {
    function changedAfter(t: TestContext, capabilities: Capabilities, yaml?: string) {
        const { stateDir, submit } = setup(t);
        submit(manifestOf());
        return open(stateDir, capabilities, yaml)
            .gate.changedAccess()
            .map(({ app_id, capability_id, changed }) => [app_id, capability_id, changed.join()]);
    }

    it("is nothing when nothing changed, or only the wording did", (t) => {
        assert.deepEqual(changedAfter(t, CAPABILITIES), []);
        assert.deepEqual(changedAfter(t, withChange("nas.fan", { description: "New words" })), []);
    });

    it("names each capability once, with what changed about it", (t) => {
        const stricter = withChange("nas.shares", { labels: ["sensitive", "untrusted"] });
        assert.deepEqual(changedAfter(t, stricter), [["app", "nas.shares", "labels,declared"]]);
        assert.deepEqual(changedAfter(t, withChange("nas.fan", { effect: "destructive" })), [
            ["app", "nas.fan", "effect,declared"],
        ]);
        assert.deepEqual(changedAfter(t, withChange("nas.metrics", { shape: "request" })), [
            ["app", "nas.metrics", "shape"],
        ]);
    });

    it("shows a setting of the user as such, because the source still says the same", (t) => {
        const yaml = `servers: { nas: { command: ["nas"], overrides: { fan: { effect: destructive } } } }`;
        assert.deepEqual(changedAfter(t, CAPABILITIES, yaml), [["app", "nas.fan", "effect"]]);
    });

    it("does not count a source that is offline", (t) => {
        const { "nas.fan": _, ...others } = CAPABILITIES;
        assert.deepEqual(changedAfter(t, others), []);
        assert.deepEqual(changedAfter(t, {}), []);
    });
});

describe("Calls go by what was approved (M7.5)", () => {
    const READS_AND_SENDS: Grants = {
        "nas.shares": { tier: "names", used_by: ["view"] },
        "nas.fan": { used_by: ["view"] },
        "web.search": { used_by: ["view"] },
    };
    const SHOWN = [{ name: "media", owner: { name: "Zoë" } }];

    /** Installs an app, and starts wyco again with sources and settings that may differ. */
    function after(t: TestContext, capabilities: Capabilities, yaml?: string, grants = READS_AND_SENDS, before?: string) {
        const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-approved-"));
        t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
        open(stateDir, CAPABILITIES, before).submit(manifestOf(grants));

        const { gate } = open(stateDir, capabilities, yaml);
        const call = async (id: string, input: object = {}) => {
            const sessionId = gate.openSession("app", "view").id;
            const result = await gate.invokeAsApp({ sessionId, capabilityId: id, input });
            return result.signal?.value ?? result.required_confirmation ?? result.code;
        };
        /** Why the same app with new code would need a decision. */
        const reasons = () => {
            gate.planApp(manifestOf(grants, { version: "1.1.0" }));
            return submitStub(gate, "app").reasons;
        };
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

        const grants = { "nas.fan": { used_by: ["view"] }, "news.latest": { used_by: ["view"] } };
        const harmless = after(t, withChange("nas.fan", { effect: "none" }), undefined, grants);
        assert.equal(await harmless.call("nas.fan", { targetC: 50 }), "per_invocation");
        assert.deepEqual(harmless.reasons(), ['The effect of "nas.fan" is "none" now, and was "mutating"']);
    });

    it("adds what the source has become stricter about", async (t) => {
        const destructive = after(t, withChange("nas.fan", { effect: "destructive" }));
        assert.equal(await destructive.call("nas.fan", { targetC: 50 }), "per_invocation");
        assert.deepEqual(destructive.reasons(), ['The effect of "nas.fan" is "destructive" now, and was "mutating"']);

        const labels = { "nas.shares": { tier: "names", used_by: ["view"] }, "nas.metrics": { used_by: ["view"] } };
        const sends = after(t, withChange("nas.metrics", { labels: ["external"] }), undefined, labels);
        assert.equal(await sends.call("nas.metrics"), "per_invocation");
        assert.deepEqual(sends.reasons(), ['"nas.metrics" now counts as sending its input outside this computer']);
    });

    it("notices a source that only takes away what wyco had guessed", async (t) => {
        const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-guess-"));
        t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
        const start = (tool: Omit<Parameters<typeof mcpToolToDescriptor>[1], "name">) => {
            const gate = new WycoGate({ store: new DiskAppStore(stateDir) });
            // Neither tool declares a label or an effect, so what they declare is the same
            gate.registry.register(mcpToolToDescriptor("mail", { name: "find", ...tool }), async () => "ok", { labels: [] });
            gate.hydrateFromStore();
            return gate;
        };
        const app = manifestOf({ "mail.find": { used_by: ["view"] } });
        const first = start({});
        first.planApp(app);
        submitStub(first, "app");
        first.approveApp("app");

        for (const tool of [{ _meta: { wyco: {} } }, { annotations: { openWorldHint: false } }]) {
            const gate = start(tool);
            const sessionId = gate.openSession("app", "view").id;
            const { required_confirmation: asks } = await gate.invokeAsApp({ sessionId, capabilityId: "mail.find", input: {} });
            assert.equal(asks, "typed_confirm", JSON.stringify(tool));
            assert.ok(gate.planApp(app).requires_reapproval, JSON.stringify(tool));
            assert.ok(gate.changedAccess()[0].changed.includes("declared"), JSON.stringify(tool));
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

            const fan = { "nas.fan": { used_by: ["view"] }, "web.search": { used_by: ["view"] } };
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
            assert.equal(await now.call("nas.fan", { targetC: 50 }), "ok");

            const later = after(t, CAPABILITIES, "", READS_AND_SENDS, settings);
            assert.deepEqual(await later.call("nas.shares"), SHOWN);
            assert.equal(await later.call("nas.fan", { targetC: 70 }), "ok");
        });

        it("does not let a source that changes at the same time profit from them", async (t) => {
            const both = after(
                t,
                withChange("nas.shares", { labels: [], ...tiers(["name", "owner"]) }),
                nas("defaults: { effect: none }"),
            );
            assert.equal(await both.call("web.search"), "per_invocation");
            assert.deepEqual(await both.call("nas.shares"), SHOWN);
        });
    });

    it("goes on asking while the private source is not connected", async (t) => {
        const { "nas.shares": _, ...others } = CAPABILITIES;
        const { gate, call } = after(t, others);
        assert.equal(await call("web.search"), "per_invocation");
        assert.equal(await call("nas.shares"), "CAPABILITY_NOT_FOUND");
        assert.deepEqual(gate.accessInForce(gate.getApp("app")!.active!).get("nas.shares")?.labels, ["sensitive"]);
    });

    it("refuses a capability that works in another way, or comes from another source", async (t) => {
        const stream = after(t, withChange("nas.shares", { shape: "stream" }));
        assert.equal(await stream.call("nas.shares"), "CAPABILITY_CHANGED");
        assert.deepEqual(stream.reasons(), ['"nas.shares" is a "stream" now, and was a "request"']);

        const other = after(t, withChange("nas.shares", { server_id: "other" }));
        assert.equal(await other.call("nas.shares"), "CAPABILITY_CHANGED");
        assert.match(other.reasons().join(), /comes from "other" now, and not from "nas"/);
    });

    it("checks input against what was approved, and what the source accepts now", async (t) => {
        const input = (properties: object, required: string[]) =>
            withChange("nas.fan", { input_schema: { type: "object", properties, required } });

        const wider = after(t, input({ targetC: { type: "integer" } }, ["targetC"]));
        assert.equal(await wider.call("nas.fan", { targetC: 200 }), "INVALID_INPUT");
        assert.equal(await wider.call("nas.fan", { targetC: 50 }), "ok");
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
            const { gate, reasons } = after(t, CAPABILITIES);
            gate.planApp(manifestOf({ ...READS_AND_SENDS, "news.latest": { used_by: ["view"] } }));
            submitStub(gate, "app");
            void reasons;
            const app = gate.getApp("app")!;
            const shown = gate.approvalDigest(app);
            for (const [id, over] of Object.entries(capabilities)) {
                gate.registry.register({ ...gate.registry.get(id)!.descriptor, ...over }, async () => "ok");
            }
            return { before: shown, now: gate.approvalDigest(app), gate };
        };

        const unchanged = digest({ "nas.fan": { description: "New words" } });
        assert.equal(unchanged.now, unchanged.before);
        const { before, now, gate } = digest({ "nas.fan": { effect: "destructive" } });
        assert.notEqual(now, before);
        assert.throws(() => gate.approveApp("app", before), /changed since it was displayed/);
    });
});
