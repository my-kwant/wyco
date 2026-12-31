import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { DaemonAuth, WycoGate, createDaemonApp } from "../../dist/exports.js";
import { TEXT, install, program, submit, view, type Units } from "../helpers.ts";

const UNITS = {
    game: program(),
    focus: program({}, { output: undefined }),
    board: view(),
    quote: program({}, { input: TEXT }),
    answer: program({}, { output: { shape: "request", schema: TEXT } }),
};

const settled = () => new Promise((resolve) => setTimeout(resolve, 20));

/** wyco with programs that nothing runs. `switched` says what would have been switched. */
function setup(units: Units = UNITS) {
    const gate = new WycoGate();
    const auth = new DaemonAuth();
    const app = createDaemonApp(gate, undefined, { auth });
    const switched: string[] = [];
    gate.switching.switchWith({
        switchOn: async (unitId, agentStart) => void switched.push(`${unitId} on, ${agentStart}`),
        switchOff: async (unitId) => void switched.push(`${unitId} off`),
    });
    install(gate, units);

    const as = (token: string) => async (method: string, route: string, body?: object) => {
        const headers = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
        const res = await app.request(route, { method, headers, body: body && JSON.stringify(body) });
        const answer = (await res.json()) as Record<string, any>;
        return { ...answer, http: res.status } as Record<string, any>;
    };
    const [agent, user] = [as(auth.agentToken), as(auth.shellToken)];
    /** An agent asks for this, over HTTP. */
    const wants = (unitId: string, on = true) =>
        agent("POST", `/units/${unitId}/switch`, { on, purpose: "Go into game mode", session_id: "claude" });
    const decide = (requestId: string, decision: "approve" | "decline") =>
        user("POST", `/requests/${requestId}/decide`, { stage: "confirmation", decision });
    const collect = async (requestId: string) => (await agent("POST", `/requests/${requestId}/collect`, {})).status;
    const letFreely = (minutes: number | null) => user("POST", "/agents/free-switching", { minutes });
    const isFree = async () => (await user("GET", "/requests")).free_switching;
    return { gate, switched, agent, user, wants, decide, collect, letFreely, isFree };
}

describe("An agent that switches a program", () => {
    it("has to wait until the user allows it", async () => {
        const { gate, switched, user, wants, decide, collect } = setup();
        const asked = await wants("game");
        assert.deepEqual([asked.http, asked.status], [202, "awaiting_approval"]);
        const [question] = (await user("GET", "/requests")).requests;
        assert.deepEqual(
            [question.kind, question.target, question.input, question.purpose, question.actor_id],
            ["switch", "game", { on: true }, "Go into game mode", "claude"],
        );
        assert.deepEqual([switched, await collect(asked.request_id)], [[], "pending"]);

        assert.equal((await decide(asked.request_id, "approve")).status, "released");
        assert.deepEqual([switched, await collect(asked.request_id)], [["game on, allowed"], "released"]);
        const off = await wants("game", false);
        await decide(off.request_id, "approve");
        assert.deepEqual(switched, ["game on, allowed", "game off"]);

        const said = gate.audit.list().map(({ actor, action, details }) => [actor, action, details?.asked]);
        assert.deepEqual(said.slice(-4), [
            ["user", "confirm:game", undefined],
            ["agent", "switch_on:game", true],
            ["user", "confirm:game", undefined],
            ["agent", "switch_off:game", true],
        ]);
    });

    it("changes nothing if the user doesn't want it", async () => {
        const { switched, wants, decide, collect } = setup();
        const { request_id: id } = await wants("game");
        await decide(id, "decline");
        assert.deepEqual([switched, await collect(id)], [[], "declined"]);
    });

    it("needs no answer while the user lets agents do it", async (t: TestContext) => {
        t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
        const { gate, switched, wants, letFreely, isFree } = setup();
        assert.equal(await isFree(), null);
        await letFreely(15);
        assert.deepEqual(await isFree(), { until: 1_000_000 + 15 * 60_000 });
        const { http, status } = await wants("game");
        assert.deepEqual([http, status, switched], [200, "ok", ["game on, unasked"]]);
        assert.equal((await wants("game", false)).status, "ok");
        assert.deepEqual([switched.at(-1), gate.approvals.list()], ["game off", []]);
        assert.equal(gate.audit.list().at(-1)!.details?.asked, false);

        t.mock.timers.tick(15 * 60_000 - 1);
        assert.equal((await wants("game")).status, "ok");
        t.mock.timers.tick(1);
        assert.equal((await wants("game")).status, "awaiting_approval");
        assert.equal(await isFree(), null);
    });

    it("needs none until wyco stops, or until the user ends that", async () => {
        const { user, wants, letFreely, isFree } = setup();
        await letFreely(null);
        assert.deepEqual(await isFree(), { until: null });
        assert.equal((await wants("focus")).status, "ok");
        await user("DELETE", "/agents/free-switching");
        assert.equal(await isFree(), null);
        assert.equal((await wants("focus")).status, "awaiting_approval");
        assert.equal(setup().gate.switching.freeSwitching, null, "it never outlasts wyco");
    });

    it("can't let itself do that", async () => {
        const { agent, wants } = setup();
        const answers = [await agent("POST", "/agents/free-switching", { minutes: 60 }), await agent("DELETE", "/agents/free-switching")];
        assert.deepEqual(answers.map(({ code }) => code), ["SHELL_ONLY", "SHELL_ONLY"]);
        assert.equal((await wants("game")).status, "awaiting_approval");
    });

    it("hears why a unit has no switch", async () => {
        const { gate, switched, wants, letFreely } = setup({ ...UNITS, stuck: program({ game: {} }) });
        submit(gate, { planned: program() });
        gate.removeUnit("game");
        await letFreely(null);
        const says = async (unitId: string) => {
            const { http, code, message } = await wants(unitId);
            assert.deepEqual([http, code], [400, "NOT_SWITCHABLE"], unitId);
            return message as string;
        };
        assert.match(await says("nothing"), /no unit "nothing"/);
        assert.match(await says("planned"), /has to allow "planned" first/);
        assert.match(await says("board"), /wyco\.open_unit/);
        assert.match(await says("quote"), /wyco\.invoke/);
        assert.match(await says("answer"), /wyco\.invoke/);
        assert.match(await says("stuck"), /is paused/);
        assert.deepEqual(switched, []);
    });

    it("isn't answered for a unit that has changed or gone since", async () => {
        const { gate, switched, wants, decide, collect } = setup();
        const [game, focus] = [await wants("game"), await wants("focus")];
        install(gate, { game: program({}, { purpose: "Something new" }) }, "// new");
        await settled();
        assert.equal(await collect(game.request_id), "expired");
        assert.equal(await collect(focus.request_id), "pending", "another unit has nothing to do with it");
        assert.equal((await decide(game.request_id, "approve")).http, 409);
        assert.deepEqual(switched, []);
    });

    it("hears that it didn't work, and the question is gone", async () => {
        const { gate, user, wants, decide, collect } = setup();
        const { request_id: id } = await wants("game");
        gate.switching.switchWith({ switchOn: () => Promise.reject(new Error("No room")), switchOff: async () => {} });
        assert.equal((await decide(id, "approve")).status, "failed");
        assert.equal(await collect(id), "failed");
        const { requests } = await user("GET", "/requests");
        assert.deepEqual(requests.filter(({ status }: { status: string }) => status.startsWith("awaiting")), []);
    });

    it("doesn't hear how it went if the user wasn't asked", async () => {
        const { gate, wants, letFreely } = setup();
        await letFreely(null);
        const switchOff = () => Promise.reject(new Error("Still running"));
        gate.switching.switchWith({ switchOn: () => new Promise(() => {}), switchOff });
        assert.deepEqual([(await wants("game")).status, (await wants("game", false)).status], ["ok", "ok"]);
        await settled();
        const { action, outcome, details } = gate.audit.list().at(-1)!;
        assert.deepEqual([action, outcome, details?.message], ["switch_off:game", "denied", "Still running"]);
    });

    it("can only do it 20 times a minute without asking", async () => {
        const { switched, wants, letFreely } = setup();
        await letFreely(60);
        for (let i = 0; i < 20; i++) {
            assert.equal((await wants("game")).status, "ok");
        }
        const { http, status } = await wants("game");
        assert.deepEqual([http, status, switched.length], [429, "rate_limited", 20]);
    });

    it("says what it wants, or is refused", async () => {
        const { agent } = setup();
        assert.equal((await agent("POST", "/units/game/switch", { purpose: "Try it" })).http, 400);
    });
});
