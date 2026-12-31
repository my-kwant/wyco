import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DaemonAuth, WycoGate, createDaemonApp } from "../../dist/exports.js";
import { environmentOf, install, program, view, type Units } from "../helpers.ts";

const NOTIFY = { "core.notify": {} };

function setup(units: Units) {
    const gate = new WycoGate();
    install(gate, units);
    const say = (unitId: string, input: unknown = { level: "info", message: "Hello" }) => {
        const { id: sessionId } = gate.calls.openSession(unitId);
        return gate.calls.invokeAsUnit({ sessionId, capabilityId: "core.notify", input });
    };
    return { gate, say, messages: () => gate.inbox.list().map((m) => [m.unit_id, m.level, m.message]) };
}

describe("Messages in the user's inbox", () => {
    it("come from views and programs alike, if the user allowed them that", async () => {
        const { gate, say, messages } = setup({ board: view(NOTIFY), watcher: program(NOTIFY), other: view() });
        const heard: string[] = [];
        gate.inbox.added$.subscribe(({ unit_id }) => heard.push(unit_id));

        assert.equal((await say("board")).status, "ok");
        assert.equal((await say("watcher", { level: "alert", message: "Hot" })).status, "ok");
        assert.equal((await say("other")).code, "FORBIDDEN_CAPABILITY");
        assert.equal((await say("board", { level: "loud", message: "Hello" })).code, "INVALID_INPUT");
        assert.deepEqual(messages(), [["board", "info", "Hello"], ["watcher", "alert", "Hot"]]);
        assert.deepEqual(heard, ["board", "watcher"]);
    });

    it("never need a question, whatever the unit can read", () => {
        const { gate } = setup({});
        const labels = ["sensitive", "untrusted"] as const;
        gate.registry.register(
            {
                id: "mail.read",
                server_id: "mail",
                description: "",
                shape: "request",
                labels: [...labels],
                effect: "none",
                input_schema: {},
                output_schema: {},
                tiers: { full: { reduce: "full" } },
                tier_order: ["full"],
                attested: true,
            },
            async () => "text",
        );
        const { capabilities } = environmentOf(program({ ...NOTIFY, "mail.read": {} }), gate.registry);
        assert.deepEqual(capabilities.map(({ id, asks }) => [id, asks.mode]), [["core.notify", "none"], ["mail.read", "none"]]);
    });

    it("are limited for each unit, and dropped without an error, which would end a program", async () => {
        const { gate, say } = setup({ board: view(NOTIFY), watcher: program(NOTIFY) });
        for (let i = 0; i < 35; i++) {
            assert.equal((await say("board")).status, "ok");
        }
        assert.equal(gate.inbox.list("board").length, 30);
        await say("watcher");
        assert.equal(gate.inbox.list("watcher").length, 1);
    });

    it("are not for agents to read, and are in the history without their text", async () => {
        const { gate, say } = setup({ board: view(NOTIFY) });
        await say("board", { level: "info", message: "PRIVATE" });
        const auth = new DaemonAuth();
        const app = createDaemonApp(gate, undefined, { auth });
        const read = (token: string) => app.request("/notifications", { headers: { Authorization: `Bearer ${token}` } });
        assert.equal((await read(auth.agentToken)).status, 403);
        assert.match(await (await read(auth.shellToken)).text(), /PRIVATE/);

        const records = gate.audit.list({ actor_id: "board" });
        assert.ok(records.some(({ action, outcome }) => action === "invoke:core.notify" && outcome === "granted"));
        assert.doesNotMatch(JSON.stringify(records), /PRIVATE/);
    });
});
