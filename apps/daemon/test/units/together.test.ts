import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CapabilityDescriptor } from "@wyco/core";
import { SubmissionQueue, USER, WycoGate, type CapabilityInvoker } from "../../dist/exports.js";
import { install, program, sendCode, submit, view, type Units } from "../helpers.ts";

const AGENT = { actor: "agent", actor_id: "claude" } as const;

const VIEW = "export default function View() { return <p>Shown</p>; }";
/** Shows one field of what the program sends. */
const showing = (field: string) => `
import { useEffect, useState } from "react";
import { watch } from "@wyco/units";
export default function View() {
    const [shown, setShown] = useState("");
    useEffect(() => {
        const following = watch().subscribe((value) => setShown(value.${field}));
        return () => following.unsubscribe();
    }, []);
    return <p>{shown}</p>;
}`;
const sending = (value: object) =>
    `import { of } from "rxjs"; export default () => of(${JSON.stringify(value)});`;

/** A program that sends objects with these fields. */
const sends = (...fields: string[]) =>
    program(
        {},
        {
            output: {
                shape: "stream",
                schema: {
                    type: "object",
                    properties: Object.fromEntries(fields.map((field) => [field, { type: "string" }])),
                    required: fields,
                    additionalProperties: false,
                },
            },
        },
    );
const BOARD = view({ watch: {} });

function setup() {
    const gate = new WycoGate();
    const offerOf = (id: string, over: Partial<CapabilityDescriptor> = {}) => {
        const descriptor: CapabilityDescriptor = {
            id,
            server_id: "t",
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
        const invoker: CapabilityInvoker = async () => "ok";
        return { descriptor, declared: descriptor, invoker };
    };
    /** What the source says from now on. */
    const change = (over?: Partial<CapabilityDescriptor>) =>
        gate.registry.replace("t", [offerOf("t.read", over), offerOf("t.other", over)]);
    gate.registry.connect("t", [offerOf("t.read"), offerOf("t.other")]);

    const queue = new SubmissionQueue(gate);
    const send = async (units: Units, sources: Record<string, string>) => {
        gate.planUnits({ units });
        const code = Object.entries(sources).map(([id, source]) => [id, { source }]);
        return (await sendCode(queue, AGENT, Object.fromEntries(code))).response;
    };
    const waiting = () => gate.listUnits().flatMap(({ id, waiting: update }) => (update ? [id] : []));
    return { gate, change, queue, send, waiting };
}

/** Both in use: a program that sends a text, and a view that shows it. */
async function installed() {
    const all = setup();
    const response = await all.send(
        { watch: sends("text"), board: BOARD },
        { watch: sending({ text: "one" }), board: showing("text") },
    );
    assert.equal(response.ok, true, JSON.stringify(response));
    all.gate.approveUnit("board");
    return all;
}

describe("Units that belong together are decided on together", () => {
    it("takes one answer for all of them, about exactly what was shown for each", () => {
        const { gate, waiting } = setup();
        submit(gate, { board: view({ watch: {} }), watch: program({ feed: {} }), feed: program(), other: view() });
        // In the order in which they can be put to use
        for (const id of ["board", "watch", "feed"]) {
            assert.deepEqual(gate.updatesWith(id), ["feed", "watch", "board"]);
        }
        const digests = ["board", "watch", "feed", "other"].map((id) => gate.approvalDigest(gate.getUnit(id)!));
        assert.equal(new Set(digests).size, 2);

        const decisions = gate.approveUnit("watch", digests[0]);
        assert.deepEqual(
            decisions.map(({ action, actor_id, trace }) => [action, actor_id, trace?.unit_id]),
            ["feed", "watch", "board"].map((id) => ["approve_manifest", USER.actor_id, id]),
        );
        assert.deepEqual(waiting(), ["other"]);
        assert.ok(gate.calls.openSession("board"));
    });

    it("takes no answer once one of them was replaced", () => {
        const { gate, waiting } = setup();
        const units = { board: view({ watch: {} }), watch: program() };
        submit(gate, units);
        const shown = gate.approvalDigest(gate.getUnit("board")!);
        submit(gate, { watch: units.watch }, "// something else");
        assert.throws(() => gate.approveUnit("board", shown), /changed since it was displayed/);
        assert.deepEqual(waiting().sort(), ["board", "watch"]);
    });

    it("turns all of them down together", () => {
        const { gate, waiting } = setup();
        submit(gate, { board: view({ watch: {} }), watch: program() });
        assert.equal(gate.declineUpdate("watch").length, 2);
        assert.deepEqual(waiting(), []);
        assert.throws(() => gate.calls.openSession("board"), /no approved version/);
    });

    it("holds an update back that needs another one, also if it asks for nothing itself", () => {
        const { gate } = setup();
        install(gate, { board: view({ watch: {} }), watch: program() });
        const results = submit(
            gate,
            { watch: program({ "t.read": {} }), board: view({ watch: {} }, { purpose: "Show more" }) },
            "// new",
        );
        assert.deepEqual([results.board!.status, results.board!.reasons], ["awaiting_approval", []]);
        gate.approveUnit("board");
        assert.equal(gate.getUnit("watch")!.active!.number, 2);
    });

    it("never lets two updates make a circle that were fine when each was made", () => {
        const { gate, change } = setup();
        install(gate, { one: program({ two: {} }), two: program() });
        // The first one would no longer use the second, so that can use the first
        submit(gate, { one: program({ "t.read": {} }) }, "// new");
        assert.equal(submit(gate, { two: program({ one: {} }) }, "// new").two!.status, "awaiting_approval");

        // Then its source changes, and only the second can still be decided on
        change({ labels: ["sensitive"] });
        assert.deepEqual(gate.updatesWith("two"), ["two"]);
        assert.throws(() => gate.approveUnit("two"), /can't use each other in a circle: two uses one uses two/);
        assert.equal(gate.getUnit("two")!.active!.number, 1);
    });
});

describe("A unit that others use is changed", () => {
    it("leaves them alone if they get the same from it", async () => {
        const { gate, send } = await installed();
        const session = gate.calls.openSession("board").id;
        const { units, rebuilt } = await send({ watch: sends("text") }, { watch: sending({ text: "two" }) });
        assert.deepEqual([units.watch!.update, rebuilt], ["active", undefined]);
        assert.ok(gate.calls.callerOf(session));
    });

    it("builds them again if they still fit, and asks about all at once", async () => {
        const { gate, send, waiting } = await installed();
        const { ok, units, rebuilt } = await send(
            { watch: sends("text", "more") },
            { watch: sending({ text: "two", more: "x" }) },
        );
        assert.deepEqual([ok, units.watch!.update, rebuilt], [true, "awaiting_approval", ["board"]]);
        assert.deepEqual(waiting().sort(), ["board", "watch"]);
        // Until then, both go on as they are
        assert.ok(gate.calls.openSession("board"));

        assert.equal(gate.approveUnit("watch").length, 2);
        assert.deepEqual(gate.getUnit("board")!.slot.pausedBy, []);
        assert.equal(gate.getUnit("board")!.active!.code.source, showing("text"));
    });

    it("refuses the change if they no longer fit, until both are sent together", async () => {
        const { gate, send, waiting } = await installed();
        const units = { watch: sends("title"), board: BOARD };
        const watch = sending({ title: "two" });
        const { ok, diagnostics } = await send(units, { watch });
        assert.equal(ok, false);
        assert.deepEqual(Object.keys(diagnostics!), ["board"]);
        assert.match(diagnostics!.board!.join("\n"), /^It uses what you changed, and no longer fits[\s\S]*'text'/);
        assert.deepEqual(waiting(), []);
        assert.equal(gate.getUnit("watch")!.active!.code.source, sending({ text: "one" }));

        const { ok: isAccepted } = await send(units, { watch, board: showing("title") });
        assert.equal(isAccepted, true);
        assert.deepEqual(waiting().sort(), ["board", "watch"]);
    });

    it("refuses it as well if they would have nothing left to use", async () => {
        const { gate, send } = await installed();
        const { ok, diagnostics } = await send(
            { watch: program({}, { output: undefined }) },
            { watch: sending({}) },
        );
        assert.equal(ok, false);
        assert.match(diagnostics!.board!.join(), /no longer fits/);
        assert.ok(gate.calls.openSession("board"));
    });

    it("does not wait for one that is paused already", async () => {
        const { gate, send, waiting } = await installed();
        const both = { board: view({ watch: {}, "t.read": {} }) };
        await send(both, { board: showing("text") });
        gate.approveUnit("board");
        gate.registry.replace("t", []);
        assert.match(gate.getUnit("board")!.slot.pausedBy.join(), /"t.read" is not available/);

        const { ok, units } = await send({ watch: sends("title") }, { watch: sending({ title: "two" }) });
        assert.deepEqual([ok, units.watch!.update, waiting()], [true, "awaiting_approval", ["watch"]]);
    });

    it("says which unit is wrong, and hands over none of them", async () => {
        const { gate, send } = setup();
        const { ok, diagnostics } = await send(
            { watch: sends("text"), board: BOARD, other: view() },
            { watch: sending({ text: 1 }), board: showing("text"), other: VIEW },
        );
        assert.deepEqual([ok, Object.keys(diagnostics!)], [false, ["watch"]]);
        for (const { active, waiting, draft } of gate.listUnits()) {
            assert.deepEqual([active, waiting, draft?.source === undefined], [null, null, false]);
        }
    });
});
