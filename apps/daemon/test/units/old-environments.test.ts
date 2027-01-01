import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { CapabilityDescriptor } from "@wyco/core";
import { DiskUnitStore, EnvironmentStore, WycoGate, parseWycoYaml } from "../../dist/exports.js";
import { install, view } from "../helpers.ts";

type Use = Record<string, unknown>;

/** One use as it was saved until 2027. */
const use = (over: Use): Use => ({
    id: "home.act",
    source: "home",
    shape: "fire",
    labels: [],
    effect: "mutating",
    tier: "full",
    shows: { reduce: "full" },
    input_schema: { type: "object", properties: {} },
    output_schema: { type: "null" },
    input_limits: {},
    asks: { mode: "none", because: [] },
    declared: { labels: [], effect: "mutating", shows: { reduce: "full" } },
    ...over,
});

const sorted = (value: unknown): unknown => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return Array.isArray(value) ? value.map(sorted) : value;
    }
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, item]) => [key, sorted(item)]));
};

const digestOf = (content: unknown) =>
    crypto.createHash("sha256").update(JSON.stringify(sorted(content))).digest("hex");

function saveOld(stateDir: string, ...capabilities: Use[]): string {
    const environment = { format: 1, runs: "screen", capabilities };
    const id = `env_${digestOf(environment)}`;
    fs.mkdirSync(path.join(stateDir, "environments"), { recursive: true });
    fs.writeFileSync(path.join(stateDir, "environments", `${id}.json`), JSON.stringify(environment));
    return id;
}

function folder(t: TestContext): string {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-old-"));
    t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
    return stateDir;
}

describe("What was approved before asks_when", () => {
    it("is read in the words of today", (t) => {
        const stateDir = folder(t);
        const read = (over: Use) => {
            const { capabilities } = new EnvironmentStore(stateDir).get(saveOld(stateDir, use(over)));
            const { shape, asks_when, assumed, declared } = capabilities[0];
            return { shape, asks_when, assumed, declared };
        };
        const says = (effect?: string, labels: string[] = []) => ({ labels, ...(effect ? { effect } : {}) });

        assert.deepEqual(read({ declared: says("mutating") }), {
            shape: "action",
            asks_when: "tainted",
            assumed: undefined,
            declared: { labels: [], shape: "action", asks_when: "tainted" },
        });
        const wipe = read({ shape: "request", effect: "destructive", declared: says("destructive") });
        assert.deepEqual([wipe.shape, wipe.asks_when, wipe.declared.asks_when], ["action", "always", "always"]);
        for (const shape of ["request", "stream"]) {
            const reads = read({ shape, effect: "none", declared: says("none") });
            assert.deepEqual(reads, { shape, asks_when: undefined, assumed: undefined, declared: { labels: [], shape } });
        }
        const notify = read({ effect: "none", declared: says("none") });
        assert.deepEqual([notify.shape, notify.asks_when], ["action", "never"]);
        assert.deepEqual(read({ declared: says() }).declared, { labels: [] }, "what nobody said stays open");
    });

    it("never asks where the user had said that it has no effect, unless it sends something out", (t) => {
        const stateDir = folder(t);
        const read = (labels: string[]) => {
            const set = use({ shape: "request", labels, effect: "none", assumed: { labels, effect: "mutating" } });
            const { capabilities } = new EnvironmentStore(stateDir).get(saveOld(stateDir, set));
            return [capabilities[0].shape, capabilities[0].asks_when, capabilities[0].assumed?.asks_when];
        };
        assert.deepEqual(read([]), ["action", "never", "tainted"]);
        assert.deepEqual(read(["external"]), ["action", "tainted", "tainted"]);
    });

    it("is still refused if the file was changed", (t) => {
        const stateDir = folder(t);
        const id = saveOld(stateDir, use({}));
        const file = path.join(stateDir, "environments", `${id}.json`);
        fs.writeFileSync(file, fs.readFileSync(file, "utf8").replaceAll("mutating", "none"));
        assert.throws(() => new EnvironmentStore(stateDir).get(id), /damaged/);
    });
});

describe("A unit that was approved before asks_when", () => {
    const SOURCES: Record<string, Partial<CapabilityDescriptor>> = {
        "home.act": { shape: "action", asks_when: "tainted", output_schema: { type: "null" } },
        "home.wipe": { shape: "action", asks_when: "always" },
        "home.state": { shape: "stream" },
        "news.read": { labels: ["untrusted"] },
    };

    function start(stateDir: string, yaml = "") {
        const gate = new WycoGate({ store: new DiskUnitStore(stateDir) });
        gate.registry.loadConfig(parseWycoYaml(yaml));
        for (const [id, over] of Object.entries(SOURCES)) {
            const descriptor: CapabilityDescriptor = {
                id,
                server_id: id.split(".")[0],
                description: id,
                shape: "request",
                labels: [],
                input_schema: { type: "object", properties: {} },
                output_schema: { type: "string" },
                tiers: { full: { reduce: "full" } },
                tier_order: ["full"],
                attested: true,
                ...over,
            };
            gate.registry.register(descriptor, async () => "done");
        }
        gate.hydrateFromStore();
        return gate;
    }

    /** Makes the saved files of a unit what wyco would have saved until 2027. */
    function makeOld(stateDir: string): void {
        const environments = path.join(stateDir, "environments");
        const [name] = fs.readdirSync(environments);
        const { capabilities } = JSON.parse(fs.readFileSync(path.join(environments, name), "utf8")) as { capabilities: Use[] };
        const effectOf = ({ shape, asks_when }: Use) =>
            shape === "action" ? { tainted: "mutating", always: "destructive" }[String(asks_when)] : "none";
        const old = capabilities.map((saved) => {
            const { asks_when: _, ...rest } = saved;
            const { shape: _shape, asks_when: _asks, ...declared } = saved.declared as Use;
            const shape = (rest.output_schema as Use).type === "null" ? "fire" : saved.shape === "action" ? "request" : saved.shape;
            return { ...rest, shape, effect: effectOf(saved), declared: { ...declared, effect: effectOf(saved) } };
        });
        const environment = saveOld(stateDir, ...old);
        const rewrite = (file: string, change: (saved: any) => object) =>
            fs.writeFileSync(file, JSON.stringify(change(JSON.parse(fs.readFileSync(file, "utf8")))));
        for (const name of fs.readdirSync(stateDir, { recursive: true, encoding: "utf8" })) {
            const file = path.join(stateDir, name);
            if (path.basename(file) === "revision.json") {
                const [manifest, code] = ["manifest", "code"].map((part) =>
                    JSON.parse(fs.readFileSync(path.join(path.dirname(file), `${part}.json`), "utf8")),
                );
                rewrite(file, (meta) => ({
                    ...meta,
                    environment,
                    digest: digestOf([meta.installation_id, meta.parent_id, manifest, code, environment]),
                }));
            }
            if (path.basename(file) === "unit.json") {
                const old = (reason: string) => (reason === "always" ? "destructive" : reason);
                rewrite(file, (unit) => ({ ...unit, ...(unit.unasked ? { unasked: unit.unasked.map(old) } : {}) }));
            }
        }
        fs.rmSync(path.join(environments, name));
    }

    it("goes on without being allowed again, and asks what it asked before", async (t) => {
        const stateDir = folder(t);
        const board = view({ "home.act": {}, "home.wipe": {}, "home.state": {}, "news.read": {} });
        install(start(stateDir), { board });
        makeOld(stateDir);

        const gate = start(stateDir);
        const { slot, active } = gate.getUnit("board")!;
        assert.ok(active);
        assert.deepEqual(slot.pausedBy, []);
        const sessionId = gate.calls.openSession("board").id;
        const asks = async (capabilityId: string) =>
            (await gate.calls.invokeAsUnit({ sessionId, capabilityId, input: {} })).required_confirmation;
        assert.deepEqual(
            [await asks("home.act"), await asks("home.wipe"), await asks("news.read")],
            ["per_invocation", "typed_confirm", undefined],
        );
        assert.equal(gate.planUnits({ units: { board } }).board!.requires_reapproval, false);
    });

    it("keeps what the user no longer wants to be asked about", (t) => {
        const stateDir = folder(t);
        const gate = start(stateDir);
        install(gate, { board: view({ "home.wipe": {} }) });
        gate.setUnasked("board", ["always"]);
        makeOld(stateDir);
        const later = start(stateDir);
        assert.deepEqual(later.unaskedOf(later.getUnit("board")!), ["always"]);
    });
});
