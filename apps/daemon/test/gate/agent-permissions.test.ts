import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { CapabilityDescriptor } from "@wyco/core";
import { DaemonAuth, WycoGate, createDaemonApp, parseWycoYaml, type AgentChoice } from "../../dist/exports.js";
import { TEXT, install, offerAction, program, view, type Units } from "../helpers.ts";

const HOUR = 60 * 60_000;

/** wyco with an action of each kind, and a search that sends what it gets to others. */
function setup(units: Units = {}, agentChoicesFile?: string) {
    const gate = new WycoGate({ agentChoicesFile });
    gate.registry.loadConfig(parseWycoYaml('servers: { nas: { command: ["x"], overrides: { format: { agent_access: deny } } } }'));
    const called: string[] = [];
    const offer = (id: string, asksWhen: "never" | "tainted" | "always") =>
        offerAction(gate, id, asksWhen, { onCall: () => called.push(id) });
    offer("home.light", "never");
    offer("home.alarm", "tainted");
    offer("home.door", "tainted");
    offer("nas.restart", "always");
    offer("nas.format", "always");
    const read = (id: string, labels: CapabilityDescriptor["labels"]) => {
        const { asks_when: _, ...light } = gate.registry.get("home.light")!.descriptor;
        const descriptor = { ...light, id, server_id: id.split(".")[0]!, shape: "request" as const, labels, output_schema: TEXT };
        gate.registry.register(descriptor, async () => ({ text: "answer" }));
    };
    read("web.search", ["external", "untrusted"]);
    read("web.news", ["untrusted"]);
    install(gate, units);

    /** What becomes of a call by an agent. */
    const call = async (capabilityId: string, actorId = "claude") => {
        const params = { capabilityId, channel: "agent" as const, input: {}, purpose: "Try it", actorId };
        const { status, code, required_confirmation: required } = await gate.calls.invokeAsAgent(params);
        return code ?? required ?? status;
    };
    const choose = (ids: string[], choice: AgentChoice) => assert.deepEqual(gate.agents.choose(ids, choice), []);
    const listed = (id: string) => gate.agents.list().find((action) => action.id === id);
    /** What becomes of new input by an agent. */
    const input = (unitId: string) =>
        gate.updateInput({ unitId, input: { text: "hi" }, by: { actor: "agent", actor_id: "claude" } }).status;
    return { gate, called, call, choose, listed, input };
}

/** A view that takes a text, and uses something. */
const panel = (...ids: string[]) => view(Object.fromEntries(ids.map((id) => [id, {}])), { input: TEXT });

describe("What agents may do without asking", () => {
    it("is what each action says, as long as the user chooses nothing", async () => {
        const { call, gate } = setup();
        assert.equal(await call("home.light"), "ok");
        assert.equal(await call("home.alarm"), "per_invocation");
        assert.equal(await call("nas.restart"), "typed_confirm");
        assert.equal(await call("web.search"), "per_invocation");
        assert.equal(await call("web.news"), "ok");
        assert.equal(await call("nas.format"), "ACCESS_DENIED");

        const shown = gate.agents.list().map(({ id, rule, choices }) => [id, rule, choices.join()]);
        assert.deepEqual(shown, [
            ["home.light", "allow", "allow,ask,block"],
            ["home.alarm", "ask", "allow,one_hour,ask,block"],
            ["home.door", "ask", "allow,one_hour,ask,block"],
            ["nas.restart", "ask", "one_hour,ask,block"],
            ["nas.format", "block", ""],
            ["web.search", "ask", "one_hour,ask,block"],
        ]);
    });

    it("goes by what the user chose for an action, and only for that one", async () => {
        const { gate, called, call, choose } = setup();
        choose(["home.alarm"], "allow");
        assert.deepEqual([await call("home.alarm"), await call("home.door")], ["ok", "per_invocation"]);
        assert.deepEqual(gate.audit.list().at(-1)!.details?.unasked, ["untrusted"]);
        choose(["home.alarm", "home.light"], "ask");
        assert.deepEqual([await call("home.alarm"), await call("home.light")], ["per_invocation", "per_invocation"]);
        choose(["home.light"], "block");
        assert.equal(await call("home.light"), "ACCESS_DENIED");
        assert.deepEqual(called, ["home.alarm"]);
    });

    it("ends after an hour, also if the user had been asked more than wyco would", async (t: TestContext) => {
        t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
        const { call, choose, listed } = setup();
        choose(["nas.restart", "web.search", "home.alarm"], "one_hour");
        assert.equal(listed("nas.restart")!.until, 1_000_000 + HOUR);
        assert.deepEqual([await call("nas.restart"), await call("web.search"), await call("home.alarm")], ["ok", "ok", "ok"]);
        t.mock.timers.tick(HOUR);
        assert.deepEqual(
            [await call("nas.restart"), await call("web.search"), await call("home.alarm")],
            ["typed_confirm", "per_invocation", "per_invocation"],
        );
        assert.deepEqual([listed("nas.restart")!.rule, listed("nas.restart")!.until], ["ask", null]);
    });

    it("has an end if it can do harm, and can't go beyond wyco.yaml", () => {
        const { gate, listed } = setup();
        assert.deepEqual(gate.agents.choose(["home.alarm", "nas.restart", "web.search"], "allow"), ["nas.restart", "web.search"]);
        assert.equal(listed("home.alarm")!.rule, "ask", "nothing changes if one of them can't have it");
        assert.deepEqual(gate.agents.choose(["nas.format", "web.news", "nothing"], "one_hour"), ["nas.format", "web.news", "nothing"]);
    });

    it("ends if the source gives a new reason to ask", async () => {
        const { gate, call, choose } = setup();
        choose(["home.alarm"], "allow");
        offerAction(gate, "home.alarm", "always");
        assert.equal(await call("home.alarm"), "typed_confirm");
        offerAction(gate, "home.alarm", "tainted", { labels: ["external"] });
        assert.equal(await call("home.alarm"), "per_invocation");
        offerAction(gate, "home.alarm", "tainted");
        assert.equal(await call("home.alarm"), "ok");
    });

    it("has a limit, which an agent can't get around with another name", async () => {
        const { call, choose } = setup();
        choose(["home.alarm", "home.door"], "allow");
        for (let i = 0; i < 20; i++) {
            assert.equal(await call("home.alarm", `agent ${i}`), "ok");
        }
        assert.deepEqual([await call("home.alarm", "another"), await call("home.door")], ["RATE_LIMITED", "ok"]);
        for (let i = 0; i < 25; i++) {
            assert.equal(await call("home.light"), "ok", "the user didn't have to allow this one");
        }
    });

    it("still holds after a restart, and goes with a removed unit", async (t: TestContext) => {
        const folder = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-agents-"));
        t.after(() => fs.rmSync(folder, { recursive: true }));
        const file = path.join(folder, "agents.json");
        const units = { siren: program({ "home.alarm": {} }) };
        const before = setup(units, file);
        before.choose(["home.alarm", "start:siren"], "allow");
        before.choose(["home.light"], "block");

        const { gate, call, listed } = setup(units, file);
        assert.deepEqual([await call("home.alarm"), await call("home.light")], ["ok", "ACCESS_DENIED"]);
        assert.equal(listed("start:siren")!.rule, "allow");
        gate.agents.choose(["home.alarm"], "ask");
        gate.removeUnit("siren");
        install(gate, units);
        assert.equal(listed("start:siren")!.rule, "ask");
    });

    it("is up to the user alone", async () => {
        const { gate } = setup();
        const auth = new DaemonAuth();
        const app = createDaemonApp(gate, undefined, { auth });
        const as = async (token: string, method: string, route: string, body?: object) => {
            const headers = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
            const res = await app.request(route, { method, headers, body: body && JSON.stringify(body) });
            return { http: res.status, ...((await res.json()) as Record<string, any>) } as Record<string, any>;
        };
        const choice = { ids: ["home.alarm"], choice: "allow" };
        assert.equal((await as(auth.agentToken, "POST", "/agents/choose", choice)).code, "SHELL_ONLY");
        assert.equal((await as(auth.agentToken, "GET", "/agents")).code, "SHELL_ONLY");
        assert.equal((await as(auth.shellToken, "POST", "/agents/choose", choice)).http, 200);
        assert.equal((await as(auth.shellToken, "POST", "/agents/choose", { ...choice, ids: ["nas.restart"] })).http, 409);
        assert.equal((await as(auth.shellToken, "POST", "/agents/choose", { ...choice, choice: "always" })).http, 400);

        const { actions, denied } = await as(auth.shellToken, "GET", "/agents");
        assert.equal(actions.find(({ id }: { id: string }) => id === "home.alarm").rule, "allow");
        assert.deepEqual(denied, ["nas.format"]);
        const { actor, action, details } = gate.audit.list().at(-1)!;
        assert.deepEqual([actor, action, details], ["user", "agents:home.alarm", { choice: "allow" }]);
    });
});

describe("What agents may do with the user's apps", () => {
    const UNITS = {
        dim: program({ "home.light": {} }),
        siren: program({ "home.light": {}, "home.alarm": {} }),
        reset: program({ "nas.restart": {} }),
        reader: program({ "web.news": {} }),
        lookup: program({ "web.search": {} }, { input: TEXT }),
        remote: panel("home.light"),
    };

    it("follows from what they may do themselves", () => {
        const { gate, choose, listed } = setup(UNITS);
        const shown = gate.agents.list().filter(({ source }) => source === "units");
        assert.deepEqual(shown.map(({ id, rule, choices }) => [id, rule, choices.join()]), [
            ["start:dim", "allow", "allow,ask,block"],
            ["stop:dim", "ask", "allow,one_hour,ask,block"],
            ["start:siren", "ask", "allow,one_hour,ask,block"],
            ["stop:siren", "ask", "allow,one_hour,ask,block"],
            ["start:reset", "ask", "one_hour,ask,block"],
            ["stop:reset", "ask", "allow,one_hour,ask,block"],
            ["start:reader", "allow", "allow,ask,block"],
            ["stop:reader", "ask", "allow,one_hour,ask,block"],
            ["lookup", "ask", "one_hour,ask,block"],
        ]);

        choose(["home.alarm"], "one_hour");
        assert.equal(listed("start:siren")!.rule, "ask", "an app goes on after the hour");
        choose(["home.alarm"], "allow");
        assert.equal(listed("start:siren")!.rule, "allow");
        choose(["home.light"], "block");
        assert.deepEqual([listed("start:siren")!.rule, listed("start:dim")!.rule], ["ask", "ask"]);
        choose(["start:dim"], "allow");
        assert.equal(listed("start:dim")!.rule, "allow", "the user can allow it all the same");
    });

    it("goes by what a source says now, as it does for agents themselves", () => {
        const { gate, listed } = setup(UNITS);
        offerAction(gate, "home.alarm", "never");
        assert.equal(listed("start:siren")!.rule, "allow");
    });

    it("includes new input only where they may do for good what the app does", () => {
        const { choose, input } = setup({
            lamp: panel("home.light"),
            bell: panel("home.alarm", "home.light"),
            finder: panel("web.search"),
            board: view({ siren: { start: true } }, { input: TEXT }),
            siren: program({ "home.alarm": {} }),
        });
        const become = () => ["lamp", "bell", "finder", "board"].map(input);
        const [yes, no] = ["ok", "awaiting_approval"];
        assert.deepEqual(become(), [yes, no, no, no]);
        choose(["home.alarm", "web.search"], "one_hour");
        assert.deepEqual(become(), [yes, no, no, no], "the app could act on it after the hour");
        choose(["home.alarm"], "allow");
        assert.deepEqual(become(), [yes, yes, no, yes]);
        choose(["home.light"], "ask");
        assert.deepEqual(become(), [no, no, no, yes]);
    });
});
