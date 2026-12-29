import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CapabilityDescriptor, DisclosureTierSpec, JsonSchema } from "@wyco/core";
import { concat, lastValueFrom, NEVER, Observable, of } from "rxjs";
import { projectJsonSchema, projectValue, SchemaValidator, WycoGate, type CapabilityInvoker } from "../../dist/exports.js";
import { submitStub } from "../helpers.ts";

const TEXT = { type: "string" };
const NUMBER = { type: "number" };
const FULL: DisclosureTierSpec = { reduce: "full" };

const object = (properties: Record<string, JsonSchema>) => ({
    type: "object",
    properties,
    required: Object.keys(properties),
});
const listOf = (items: JsonSchema) => ({ type: "array", items });
const optional = (schema: JsonSchema) => ({ anyOf: [schema, { type: "null" }] });

/** An app that was approved for one tier of a source, which answers as told. */
function install(over: Partial<CapabilityDescriptor>, shows: DisclosureTierSpec, invoker: CapabilityInvoker) {
    const gate = new WycoGate();
    gate.registry.register(
        {
            id: "t.call",
            server_id: "t",
            description: "",
            shape: "request",
            labels: [],
            effect: "none",
            input_schema: { type: "object", properties: {} },
            output_schema: {},
            tiers: { granted: shows },
            tier_order: ["granted"],
            attested: true,
            ...over,
        },
        invoker,
    );
    gate.planApp({
        id: "app",
        name: "App",
        version: "1.0.0",
        purpose: "Test answers",
        capabilities: [{ id: "t.call", tier: "granted", used_by: ["view"] }],
        components: { view: {} },
    });
    submitStub(gate, "app");
    gate.approveApp("app");

    const params = { sessionId: gate.openSession("app", "view").id, capabilityId: "t.call", input: {} };
    const whyHeld = () => gate.listShellErrors().map(({ message }) => /answer[^ ]* is .*/.exec(message)?.[0]);
    return { gate, params, whyHeld };
}

const SHARE = object({ name: TEXT, usedPct: NUMBER, mountPath: TEXT });
const CHOSEN: DisclosureTierSpec = { fields: ["name", "usedPct"] };

describe("an answer in another form than was approved", () => {
    const share = { name: "media", usedPct: 45, mountPath: "/mnt/media" };
    const owner = object({ owner: optional(object({ name: TEXT, phones: listOf(TEXT) })) });

    const cases: [name: string, schema: JsonSchema, shows: DisclosureTierSpec, answer: unknown, why: string][] = [
        ["text for a number", listOf(SHARE), CHOSEN, [share, { ...share, usedPct: "/home/zoë" }], "answer[].usedPct is string, not number"],
        ["an object for a number", listOf(SHARE), FULL, [{ ...share, usedPct: { path: "/" } }], "answer[].usedPct is object, not number"],
        ["an error text for a list", listOf(SHARE), CHOSEN, "no access for zoë", "answer is string, not array"],
        ["something else on the way to a field", owner, { fields: ["owner.name"] }, { owner: "zoë" }, "answer.owner is string, not object"],
        ["objects for the texts in a list", owner, { fields: ["owner"] }, { owner: { phones: [{ no: 1 }] } }, "answer.owner.phones[] is object, not string"],
        ["text in an object with free keys", { type: "object", additionalProperties: NUMBER }, FULL, { a: 1, b: "x" }, "answer.* is string, not number"],
    ];
    for (const [name, output_schema, shows, answer, why] of cases) {
        it(`is held back: ${name}`, async () => {
            const { gate, params, whyHeld } = install({ output_schema }, shows, async () => answer);
            const result = await gate.invokeAsApp(params);

            assert.deepEqual([result.status, result.code, result.signal], ["error", "ANSWER_HELD", undefined]);
            assert.doesNotMatch(String(result.message), /usedPct|owner|zoë/);
            assert.deepEqual(whyHeld(), [why]);
        });
    }

    it("ends a stream, and stops its source", { timeout: 2_000 }, async () => {
        let isStopped = false;
        const values$ = new Observable<unknown>((subscriber) => {
            subscriber.add(concat(of(1, 2, "three", 4), NEVER).subscribe(subscriber));
            return () => (isStopped = true);
        });
        const { gate, params } = install({ shape: "stream", output_schema: NUMBER }, FULL, () => values$);
        const call = gate.callAsApp(params);
        assert.ok(call.status === "ok");

        const got: unknown[] = [];
        const all$ = new Observable<void>((done) => call.signal$.subscribe({ next: ({ value }) => got.push(value), error: (e) => done.error(e) }));
        await assert.rejects(lastValueFrom(all$), { code: "ANSWER_HELD" });
        assert.deepEqual(got, [1, 2]);
        assert.ok(isStopped);
    });

    it("says that an action did run, and asks again before it runs again", async () => {
        let runs = 0;
        const act = async () => {
            runs++;
            return { ok: "yes" };
        };
        const output_schema = object({ ok: { type: "boolean" } });
        const { gate, params } = install({ effect: "destructive", output_schema }, FULL, act);

        const { request_id: confirmationId } = await gate.invokeAsApp(params);
        await gate.decideRequest(confirmationId!, "confirmation", "approve", "t.call");
        const result = await gate.invokeAsApp({ ...params, confirmationId });
        assert.match(String(result.message), /did run/);
        assert.equal(runs, 1);

        assert.equal((await gate.invokeAsApp({ ...params, confirmationId })).status, "awaiting_approval");
        assert.equal(runs, 1);
    });

    it("is listed once, however often an app calls, and names the app", async () => {
        // The list grows, so the fault is in another place each time
        const values: unknown[] = [];
        const { gate, params } = install({ output_schema: listOf(NUMBER) }, FULL, async () => [...values, "x"]);
        await gate.invokeAsApp(params);
        values.push(1);
        await gate.invokeAsApp(params);
        assert.deepEqual(gate.listShellErrors().map(({ app_id: app }) => app), ["app"]);
    });

    it("still reaches an agent that calls the source itself", async () => {
        const { gate } = install({ output_schema: NUMBER }, FULL, async () => "x");
        const call = { capabilityId: "t.call", channel: "agent" as const, input: {}, purpose: "" };
        assert.equal((await gate.invokeAsAgent(call)).signal?.value, "x");
    });
});

describe("an answer that ordinary sources give", () => {
    const DISK = object({ id: TEXT, disk: object({ tempC: NUMBER }) });
    const MAYBE_LIST = object({ items: optional(listOf(object({ name: TEXT, size: { type: "integer" } }))) });
    const DISK_TEMP: DisclosureTierSpec = { fields: ["id", "disk.tempC"] };
    const ITEM_NAMES: DisclosureTierSpec = { fields: ["items[].name"] };

    const cases: [name: string, schema: JsonSchema, shows: DisclosureTierSpec, answer: unknown, passedOn: unknown][] = [
        ["leaves out what is empty", DISK, DISK_TEMP, { id: "a", disk: {} }, { id: "a" }],
        ["has null where there is nothing", DISK, FULL, { id: null, disk: null }, { id: null, disk: null }],
        ["has a field that was added later", DISK, FULL, { id: "a", disk: {}, isNew: true }, { id: "a", disk: {}, isNew: true }],
        ["has an optional list", MAYBE_LIST, ITEM_NAMES, { items: [{ name: "a", size: 1 }] }, { items: [{ name: "a" }] }],
        ["has no optional list", MAYBE_LIST, ITEM_NAMES, { items: null }, {}],
        ["has fractions for integers", { type: "integer" }, FULL, 1.5, 1.5],
        ["has a new choice", { enum: ["on", "off"] }, FULL, "standby", "standby"],
        ["is a tuple", { type: "array", prefixItems: [TEXT], items: NUMBER }, FULL, ["a", 1], ["a", 1]],
        ["comes from a tool without a schema", {}, { fields: ["name"] }, [{ name: "a", size: 1 }], [{ name: "a" }]],
        ["comes with a schema that is no JSON Schema", object({ a: { type: "str", pattern: "(?P<x>" } }), FULL, { a: "b" }, { a: "b" }],
        ["is only counted", listOf(TEXT), { reduce: "count" }, ["a", "b"], { count: 2 }],
        ["is only looked for", listOf(TEXT), { reduce: "exists" }, ["a", "b"], { exists: true }],
    ];
    for (const [name, output_schema, shows, answer, passedOn] of cases) {
        it(`is passed on if it ${name}`, async () => {
            const { gate, params } = install({ output_schema }, shows, async () => answer);
            assert.deepEqual((await gate.invokeAsApp(params)).signal?.value, passedOn);
            assert.deepEqual(gate.listShellErrors(), []);
        });
    }
});

describe("the form of what a tier passes on", () => {
    it("is cut in each of the forms that an output can have", () => {
        const row = object({ a: TEXT, b: TEXT });
        const cut = { ...object({ a: TEXT }), additionalProperties: false };
        const a = { fields: ["a"] };

        assert.deepEqual(projectJsonSchema({ ...listOf(row), type: ["array", "null"] }, a), optional(listOf(cut)));
        assert.deepEqual(projectJsonSchema({ ...row, type: ["object", "null"] }, a), optional(cut));
        assert.deepEqual(projectJsonSchema(optional(row), a), optional(cut));
        assert.deepEqual(projectJsonSchema({ oneOf: [row, listOf(row)] }, a), { anyOf: [cut, listOf(cut)] });
        assert.deepEqual(projectJsonSchema({}, a), {});
        assert.deepEqual(projectJsonSchema({ anyOf: [{ type: "null" }] }, a), optional({}));
        assert.deepEqual(projectJsonSchema({ anyOf: [optional(row), listOf(row)] }, a), {
            anyOf: [{ anyOf: [cut, listOf(cut)] }, { type: "null" }],
        });
        assert.deepEqual(projectJsonSchema(listOf(optional(row)), a), listOf(optional(cut)));
    });

    it("is null wherever the answer is, and holds nothing back from a list within a list", () => {
        const a = { fields: ["a"] };
        assert.equal(projectValue(null, a), null);
        assert.deepEqual(projectValue([null, "secret", { a: 1, b: 2 }, [{ a: 3, b: 4 }]], a), [null, {}, { a: 1 }, [{ a: 3 }]]);
        for (const path of ["rows[].a", "rows.a"]) {
            assert.deepEqual(projectValue({ rows: [null, { a: 1, b: 2 }] }, { fields: [path] }), { rows: [null, { a: 1 }] });
            assert.deepEqual(projectValue({ rows: [[{ a: 1, b: 2 }]] }, { fields: [path] }), { rows: [[{ a: 1 }]] });
        }
    });

    it("fits what the types say", () => {
        const start = { type: "object", properties: { dateTime: TEXT, date: TEXT } };
        const schema = object({ start, end: object({ date: TEXT }), tags: optional(listOf(TEXT)), constructor: TEXT });
        const tier = { fields: ["start.dateTime", "end.date", "tags[]"] };
        // An all-day event: it has a start, but not the chosen part of it
        const value = projectValue({ start: { date: "x" }, end: { date: "x" }, tags: null, constructor: "x" }, tier);
        assert.deepEqual(value, { end: { date: "x" }, tags: null });
        const projected = projectJsonSchema(schema, tier);
        assert.deepEqual(projected.required, ["end", "tags"]);
        assert.deepEqual(new SchemaValidator().validate(projected, value).errors, []);
    });

    it("has only fields of its own", () => {
        assert.deepEqual(projectValue({}, { fields: ["constructor"] }), {});
        projectValue(JSON.parse('{"__proto__":{"stray":1}}'), { fields: ["__proto__.stray"] });
        assert.equal("stray" in {}, false);
        const schema = { type: "object", properties: { constructor: TEXT } };
        assert.deepEqual(new SchemaValidator().validate(schema, {}).errors, []);
    });

    it("says that a part which may be null can be missing, unless the tier passes it on whole", () => {
        const schema = object({ rows: optional(listOf(object({ a: TEXT }))), owner: optional(object({ a: TEXT })) });
        const { required } = projectJsonSchema(schema, { fields: ["rows[].a", "owner"] });
        assert.deepEqual(required, ["owner"]);
    });
});
