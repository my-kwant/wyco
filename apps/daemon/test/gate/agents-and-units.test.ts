import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import type { CapabilityDescriptor, UnitManifest } from "@wyco/core";
import { NEVER, Observable, Subject, defer, of, throwError } from "rxjs";
import { DaemonAuth, WycoGate, createDaemonApp } from "../../dist/exports.js";
import { TEXT, install, program, submit, view, type Uses } from "../helpers.ts";

const OFFERS = {
    "bank.read": { labels: ["sensitive"] },
    "news.read": { labels: ["untrusted"] },
    "clock.read": {},
    "home.light": { effect: "mutating" },
    "home.wipe": { effect: "destructive" },
    "web.search": { labels: ["external"] },
} satisfies Record<string, Partial<CapabilityDescriptor>>;

/** A unit that takes a text and gives one answer, in a run for each call. */
const answering = (uses: Uses, over: Partial<UnitManifest> = {}) =>
    program(uses, { input: TEXT, output: { shape: "request", schema: TEXT }, ...over });

/** Lets this much time pass at once for what waits in the daemon, and lets all else happen. */
async function pass(t: TestContext, ms: number): Promise<void> {
    const settled = () => new Promise((resolve) => setTimeout(resolve, 20));
    await settled();
    t.mock.timers.tick(ms);
    await settled();
}

function setup() {
    const gate = new WycoGate();
    for (const [id, over] of Object.entries(OFFERS)) {
        const descriptor: CapabilityDescriptor = {
            id,
            server_id: id.split(".")[0]!,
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
        gate.registry.register(descriptor, async () => "done");
    }

    const auth = new DaemonAuth();
    const app = createDaemonApp(gate, undefined, { auth });
    /** What stands in for the code of each unit, and the inputs that it was started with. */
    const programs: Record<string, Observable<unknown>> = {};
    const started: Array<[unitId: string, input: unknown]> = [];
    gate.runUnitsWith((unitId, input) =>
        defer(() => {
            started.push([unitId, input]);
            return programs[unitId] ?? of({ text: "answer" });
        }),
    );

    const post = async (route: string, body: object = {}) => {
        const headers = { "Content-Type": "application/json", Authorization: `Bearer ${auth.agentToken}` };
        const res = await app.request(route, { method: "POST", headers, body: JSON.stringify(body) });
        return (await res.json()) as Record<string, any>;
    };
    /** A call as an agent makes it, over HTTP. */
    const call = (unitId: string, input: object = { text: "mine" }, channel = "agent") =>
        post("/invoke/agent", { capability_id: unitId, input, channel, purpose: "Try it" });
    const collect = (requestId: string) => post(`/requests/${requestId}/collect`);
    const asked = () => gate.approvals.list().filter(({ status }) => status.startsWith("awaiting"));
    return { gate, app, auth, programs, started, call, collect, asked };
}

describe("An agent that calls a unit", () => {
    it("gets the answer of one that can only read what isn't private", async () => {
        const { gate, call, started } = setup();
        install(gate, { headlines: answering({ "news.read": {}, "clock.read": {} }) });

        const { status, signal } = await call("headlines");
        assert.equal(status, "ok");
        assert.deepEqual(signal.value, { text: "answer" });
        const sources = signal.sources.map(({ capability_id }: { capability_id: string }) => capability_id);
        assert.deepEqual(sources.sort(), ["clock.read", "news.read"]);
        assert.deepEqual(started, [["headlines", { text: "mine" }]]);

        const [record] = gate.audit.list({ actor_id: "agent" }).slice(-1);
        assert.deepEqual([record!.action, record!.outcome], ["invoke:headlines", "granted"]);
        assert.equal(record!.trace?.unit_id, "headlines");
    });

    it("has its input checked before anything runs", async () => {
        const { gate, call, started } = setup();
        install(gate, { headlines: answering({ "news.read": {} }) });
        assert.equal((await call("headlines", { other: 1 })).code, "INVALID_INPUT");
        assert.deepEqual(started, []);
    });

    for (const [what, uses, asks, labels] of [
        ["change something", { "home.light": {} }, "per_invocation", []],
        ["send something", { "web.search": {} }, "per_invocation", ["external"]],
        // By a unit that it starts
        ["change something through another unit", { inner: {} }, "per_invocation", []],
        ["change something through one that all share", { shared: {} }, "per_invocation", []],
    ] satisfies Array<[string, Uses, string, string[]]>) {
        it(`asks the user once, with the input, before one runs that can ${what}`, async () => {
            const { gate, call, collect, asked, started } = setup();
            install(gate, { inner: answering({ "home.light": {} }), shared: program({ "home.light": {} }) });
            install(gate, { helper: answering(uses) });

            const { status, required_confirmation: required, request_id: id } = await call("helper");
            assert.deepEqual([status, required, started], ["awaiting_approval", asks, []]);
            const [question] = asked();
            assert.deepEqual([question!.target, question!.input], ["helper", { text: "mine" }]);
            assert.deepEqual(question!.labels, labels);

            assert.deepEqual(await gate.decideRequest(id, "confirmation", "approve"), { status: "released" });
            assert.deepEqual(started, [["helper", { text: "mine" }]]);
            assert.deepEqual((await collect(id)).signal.value, { text: "answer" });
            assert.deepEqual(asked(), []);
        });
    }

    it("doesn't run one that the user declines", async () => {
        const { gate, call, collect, started } = setup();
        install(gate, { helper: answering({ "home.light": {} }) });
        const { request_id: id } = await call("helper");
        await gate.decideRequest(id, "confirmation", "decline");
        assert.deepEqual([(await collect(id)).status, started], ["declined", []]);
    });

    it("can't call one that would ask during its run, where nobody could answer", async () => {
        const { gate, call, asked, started } = setup();
        install(gate, {
            leaks: answering({ "bank.read": {}, "web.search": {} }),
            wipes: answering({ "home.wipe": {} }),
            careful: answering({ "clock.read": { confirm: "per_invocation" } }),
        });
        install(gate, { outer: answering({ wipes: {} }) });
        for (const [id, before] of [
            ["leaks", "web.search"],
            ["wipes", "home.wipe"],
            ["careful", "clock.read"],
            ["outer", "home.wipe"],
        ] as const) {
            const { code, message } = await call(id);
            assert.equal(code, "UNIT_ASKS");
            assert.match(message, new RegExp(`before it calls "${before}"`));
        }
        assert.deepEqual([asked(), started], [[], []]);
    });

    it("is asked about one whose own questions the user switched off", async () => {
        const { gate, call, started } = setup();
        install(gate, { wiper: program({ "home.wipe": {} }) });
        assert.equal((await call("wiper", {})).code, "UNIT_ASKS");

        gate.setUnasked("wiper", ["destructive"]);
        const { required_confirmation: required, request_id: id } = await call("wiper", {});
        assert.equal(required, "typed_confirm");
        await assert.rejects(gate.decideRequest(id, "confirmation", "approve"), /Type "wiper"/);
        assert.deepEqual(started, []);
    });

    it("sends nothing that changes something to the shell only", async () => {
        const { gate, call } = setup();
        install(gate, { helper: answering({ "home.light": {} }), headlines: answering({ "news.read": {} }) });
        assert.equal((await call("helper", {}, "view_only")).code, "VIEW_ONLY_HAS_EFFECT");
        assert.deepEqual(await call("headlines", {}, "view_only"), { status: "ok", channel: "view_only" });
        assert.deepEqual(gate.calls.listViewJson()[0]!.signal.value, { text: "answer" });
    });

    it("takes back a question when a unit is updated, because it was about the version before", async () => {
        const { gate, call, collect, started } = setup();
        const inner = (purpose: string) => ({ inner: answering({ "home.light": {} }, { purpose }) });
        install(gate, inner("Switch it"));
        install(gate, { helper: answering({ inner: {} }) });
        const { request_id: id } = await call("helper");
        // Not the one that is called, but one that it starts
        install(gate, inner("Switch it off"), "// other code");
        assert.equal((await collect(id)).status, "expired");
        await assert.rejects(gate.decideRequest(id, "confirmation", "approve"), /expired/);
        assert.deepEqual(started, []);
    });

    it("gets the latest value of one that all share, and not the oldest it repeats", async () => {
        const { gate, call, programs } = setup();
        install(gate, { clock: program({ "clock.read": {} }) });
        const later$ = new Subject<unknown>();
        programs.clock = new Observable((all) => {
            all.next({ text: "oldest" });
            all.next({ text: "latest" });
            return later$.subscribe(all);
        });
        assert.deepEqual((await call("clock", {})).signal.value, { text: "latest" });
        assert.equal(later$.observed, false, "nobody follows it any more");
    });

    it("doesn't wait for ever for one that has nothing to send", async (t) => {
        t.mock.timers.enable({ apis: ["setInterval"] });
        const { gate, call, programs } = setup();
        install(gate, { clock: program({ "clock.read": {} }) });
        programs.clock = NEVER;
        const answer = call("clock", {});
        await pass(t, 60_000);
        assert.equal((await answer).code, "NOTHING_SENT");
    });

    it("hears why there is nothing to call", async () => {
        const { gate, call } = setup();
        submit(gate, { planned: answering({ "bank.read": {} }) });
        install(gate, { board: view({}), quiet: program({}, { output: undefined }) });
        for (const [id, why] of [
            ["planned", /has to allow/],
            ["board", /wyco\.open_unit/],
            ["quiet", /no output/],
        ] as const) {
            const { code, message } = await call(id, {});
            assert.equal(code, "UNIT_NOT_CALLABLE");
            assert.match(message, why);
        }
        assert.equal((await call("nothing", {})).code, "CAPABILITY_NOT_FOUND");
    });

    it("can't write to the inbox itself", async () => {
        const { gate, call } = setup();
        const message = { level: "alert", message: "Your bank wants you to call" };
        assert.equal((await call("core.notify", message)).code, "ONLY_FOR_UNITS");
        assert.deepEqual(gate.inbox.list(), []);
    });
});

/** The code of a unit comes from an agent. So whatever its run does could be a message to that agent. */
describe("A unit that can read private data", () => {
    const outcomes: Record<string, Observable<unknown>> = {
        answers: of({ text: "PRIVATE" }),
        fails: throwError(() => new Error("PRIVATE")),
        "ends without a value": new Observable((all) => all.complete()),
        "never answers": NEVER,
    };

    /** All that an agent can find out about a call, and about the unit after it. */
    async function seenBy(t: TestContext, what: string, channel: "agent" | "view_only") {
        t.mock.timers.reset();
        t.mock.timers.enable({ apis: ["setInterval"] });
        const { gate, app, auth, programs, call, collect, asked } = setup();
        install(gate, { saldo: answering({ "bank.read": {} }) });
        programs.saldo = outcomes[what]!;
        const { request_id: id, ...answer } = await call("saldo", {}, channel);
        const headers = { Authorization: `Bearer ${auth.agentToken}` };
        const look = async () => [
            id ? await collect(id) : null,
            await (await app.request("/units", { headers })).json(),
        ];
        const seen = { answer, atFirst: await look(), later: [] as unknown[] };
        for (const ms of [1, 60_000]) {
            await pass(t, ms);
            seen.later.push(await look());
        }
        assert.doesNotMatch(JSON.stringify(seen), /PRIVATE/);
        return { seen, gate, id: id as string, collect, asked };
    }

    for (const channel of ["agent", "view_only"] as const) {
        it(`tells the agent nothing by how its run goes (${channel})`, async (t) => {
            const { seen: expected } = await seenBy(t, "answers", channel);
            assert.equal(expected.answer.status, channel === "agent" ? "awaiting_approval" : "ok");
            for (const what of Object.keys(outcomes)) {
                assert.deepEqual((await seenBy(t, what, channel)).seen, expected, what);
            }
        });
    }

    it("gives its answer only once the user released it", async (t) => {
        const { gate, id, collect, asked } = await seenBy(t, "answers", "agent");
        const [question] = asked();
        assert.equal(question!.status, "awaiting_release");
        assert.deepEqual((question!.payload as { value: unknown }).value, { text: "PRIVATE" });
        assert.equal((await collect(id)).status, "pending");
        await gate.decideRequest(id, "release", "approve");
        assert.deepEqual((await collect(id)).signal.value, { text: "PRIVATE" });
    });

    it("lets the user decide whether the agent hears that it failed", async (t) => {
        const told = await seenBy(t, "fails", "agent");
        assert.match(told.gate.calls.listShellErrors()[0]!.message, /PRIVATE/);
        await told.gate.decideRequest(told.id, "release", "approve");
        const { status, signal } = await told.collect(told.id);
        assert.equal(status, "released");
        assert.match(signal.value.error, /failed/);
        assert.doesNotMatch(signal.value.error, /PRIVATE/);

        const kept = await seenBy(t, "fails", "agent");
        await kept.gate.decideRequest(kept.id, "release", "decline");
        assert.deepEqual(await kept.collect(kept.id), { status: "declined" });
    });

    it("doesn't show how long it took, also if the user had to allow the call", async (t) => {
        t.mock.timers.enable({ apis: ["setInterval"] });
        const { gate, call, collect, programs, asked } = setup();
        install(gate, { saldo: program({ "bank.read": {}, "web.search": {} }) });
        gate.setUnasked("saldo", ["sensitive"]);
        programs.saldo = NEVER;
        const { request_id: id } = await call("saldo", {}, "view_only");
        assert.equal(asked()[0]!.status, "awaiting_confirmation");
        await gate.decideRequest(id, "confirmation", "approve");
        assert.deepEqual(await collect(id), { status: "released" });
    });

    it("doesn't show agents that it stopped because of an error", () => {
        const { gate } = setup();
        install(gate, { saldo: program({ "bank.read": {} }), clock: program({ "clock.read": {} }) });
        for (const id of ["saldo", "clock"]) {
            gate.getUnit(id)!.lifecycle = "errored";
        }
        const seen = gate.listUnitsForAgent().map(({ id, lifecycle }) => [id, lifecycle]);
        assert.deepEqual(seen, [["saldo", "approved"], ["clock", "errored"]]);
        assert.equal(gate.getUnitForRecall("saldo")!.lifecycle, "approved");
    });
});
