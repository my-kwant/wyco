import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { startId } from "@wyco/core/shell";
import { BehaviorSubject, NEVER, defer, of } from "rxjs";
import { DaemonAuth, SubmissionQueue, WycoGate, createDaemonApp, generateDeclarations } from "../../dist/exports.js";
import { TEXT, connectLight, install, program, runner, submit, view, type Units } from "../helpers.ts";

const LIGHT = { "lighting.color": {} };
const START = { start: true };
/** A program that runs once for each call. */
const FOR_EACH_CALL = { input: { type: "object" } };
/** One that changes the light, and one that only reads how it is. */
const PROGRAMS = { mode: program(LIGHT), watch: program({ "lighting.state": {} }) };

/** wyco with a made-up light. Nothing really runs: the test says what `mode` sends, and hears what was started. */
function setup(units: Units = {}) {
    const gate = new WycoGate();
    const { control } = connectLight(gate);
    const sent = new BehaviorSubject<unknown>(null);
    const started: string[] = [];
    const run = (unitId: string) =>
        defer(() => {
            started.push(unitId);
            return NEVER;
        });
    gate.runUnitsWith(runner(run, (unitId) => (unitId === "mode" ? sent : of(null))));
    install(gate, { ...PROGRAMS, ...units });

    /** Follows something in an open view, and returns what that hears, or why it can't. */
    const follow = (unitId: string, capabilityId: string): unknown[] | string => {
        const { id: sessionId } = gate.calls.openSession(unitId);
        const res = gate.calls.callAsUnit({ sessionId, capabilityId, input: {} });
        if (res.status !== "ok") {
            return "code" in res ? res.code : res.status;
        }
        const heard: unknown[] = [];
        res.signal$.subscribe(({ value }) => heard.push(value));
        return heard;
    };
    /** What the code of a unit could call, as its agent reads it. */
    const declarationsOf = (unitId: string) => generateDeclarations(gate.getUnit(unitId)!.plannedAccess!);
    return { gate, control, sent, started, follow, declarationsOf };
}

describe("A unit that uses a program", () => {
    it("starts it by following it, if that changes nothing", () => {
        const { started, follow, declarationsOf } = setup({ board: view({ watch: {} }) });
        assert.deepEqual(follow("board", "watch"), []);
        assert.deepEqual(started, ["watch"]);
        assert.equal(follow("board", startId("watch")), "FORBIDDEN_CAPABILITY");
        assert.doesNotMatch(declarationsOf("board"), /null|start/);
    });

    it("only reads one that can change something", () => {
        const { started, sent, control, follow, declarationsOf } = setup({ board: view({ mode: {} }) });
        const heard = follow("board", "mode");
        sent.next({ text: "blue" });
        sent.next(null);
        assert.deepEqual(heard, [null, { text: "blue" }, null]);
        assert.deepEqual([started, control.status().stack, control.status().asking], [[], [], []]);

        assert.equal(follow("board", startId("mode")), "FORBIDDEN_CAPABILITY");
        assert.match(declarationsOf("board"), /function mode\([^)]*\): Observable<\{[^}]*\} \| null>;/);
        assert.match(declarationsOf("board"), /plan it with "start": true/);
        assert.doesNotMatch(declarationsOf("board"), /namespace mode/);
    });

    it("can do both if its plan says so", () => {
        const { started, sent, follow, declarationsOf } = setup({ board: view({ mode: START }) });
        sent.next({ text: "blue" });
        assert.deepEqual([follow("board", "mode"), started], [[{ text: "blue" }], []]);
        assert.deepEqual([follow("board", startId("mode")), started], [[], ["mode"]]);
        assert.match(declarationsOf("board"), /namespace mode \{[\s\S]*function start\(\): Observable<\{[^}]*\}>;/);
    });

    it("can also leave it to a press whether one starts that changes nothing", () => {
        const { started, follow } = setup({ board: view({ watch: START }), reader: view({ watch: { start: false } }) });
        assert.deepEqual([follow("board", "watch"), follow("reader", "watch"), started], [[null], [null], []]);
        assert.deepEqual([follow("board", startId("watch")), started], [[], ["watch"]]);
    });

    it("has to start one on purpose that changes something only through others", () => {
        const { started, follow } = setup({
            flash: program(LIGHT, FOR_EACH_CALL),
            calls: program({ flash: {} }),
            starts: program({ mode: START }),
            reads: program({ mode: {} }),
            board: view({ calls: {}, starts: {}, reads: {} }),
        });
        const heard = ["calls", "starts", "reads"].map((id) => follow("board", id));
        assert.deepEqual([heard, started], [[[null], [null], []], ["reads"]]);
    });

    it("runs one that takes an input by calling it, and has nothing to start", () => {
        const { gate, started, follow } = setup({ flash: program(LIGHT, FOR_EACH_CALL), board: view({ flash: {} }) });
        assert.deepEqual([follow("board", "flash"), started], [[], ["flash"]]);
        for (const id of ["flash", "lighting.state"]) {
            const plan = () => gate.planUnits({ units: { other: view({ [id]: START }) } });
            assert.throws(plan, new RegExp(`Leave "start" out of "${id}"`));
        }
    });

    it("can't list the start as something of its own", () => {
        const { gate } = setup();
        const plan = () => gate.planUnits({ units: { other: view({ [startId("mode")]: {} }) } });
        assert.throws(plan, /Leave "start:mode" out of uses/);
    });
});

describe("What the user decides about starting a program", () => {
    it("is asked again when a unit wants to start one that it only read", () => {
        const { gate } = setup({ board: view({ mode: {} }) });
        const { board } = submit(gate, { board: view({ mode: START }) });
        assert.deepEqual([board!.status, board!.reasons], ["awaiting_approval", ['Can start "mode" now']]);
        gate.approveUnit("board");
        assert.equal(submit(gate, { board: view({ mode: {} }) }).board!.status, "active");
    });

    it("says what can change then, also through others", async () => {
        const { gate } = setup({ relay: program({ mode: START }), reader: view({ mode: {} }) });
        submit(gate, { board: view({ relay: START }) });
        const auth = new DaemonAuth();
        const headers = { Host: "127.0.0.1:3000", Authorization: `Bearer ${auth.shellToken}` };
        const res = await createDaemonApp(gate, undefined, { auth }).request("/units", { headers });
        const { units } = (await res.json()) as { units: Array<{ id: string; access: Array<Record<string, unknown>> }> };
        const shown = (unitId: string) => {
            const [{ asks_when, start, changes }] = units.find(({ id }) => id === unitId)!.access as [Record<string, unknown>];
            return [asks_when, start, changes];
        };
        assert.deepEqual(shown("board"), ["tainted", true, ["lighting.color"]]);
        assert.deepEqual(shown("reader"), [undefined, false, []]);
    });

    it("counts only for what the user saw the program change", () => {
        const { gate } = setup();
        const { descriptor } = gate.registry.get("lighting.color")!;
        gate.registry.register({ ...descriptor, id: "fan.speed", server_id: "fan" }, async () => null);
        install(gate, { mode: program({ ...LIGHT, "fan.speed": {} }) });
        submit(gate, { board: view({ mode: START }) });
        const digest = () => gate.approvalDigest(gate.getUnit("board")!);
        const before = digest();
        assert.equal(digest(), before);
        // That needs no approval, as it can do less now
        assert.equal(submit(gate, { mode: program(LIGHT) }).mode!.status, "active");
        assert.notEqual(digest(), before);
    });

    it("stops a unit that counts on starting one which can change something by now", () => {
        const { gate } = setup({ board: view({ watch: {} }), other: view({ watch: START }) });
        const pausedBy = (id: string) => gate.getUnit(id)!.slot.pausedBy;
        const { id: sessionId } = gate.calls.openSession("board");
        const res = gate.calls.callAsUnit({ sessionId, capabilityId: "watch", input: {} });
        assert.ok(res.status === "ok");
        let hasEnded = false;
        res.signal$.subscribe({ complete: () => (hasEnded = true) });
        install(gate, { watch: program({ "lighting.state": {}, ...LIGHT }) });
        assert.ok(hasEnded, "also one that is open");
        assert.deepEqual(pausedBy("board"), ['"watch" can change something, and following it doesn\'t start it any more']);
        assert.deepEqual(pausedBy("other"), []);

        install(gate, { board: view({ watch: {} }) }, "// reads it");
        assert.deepEqual(pausedBy("board"), []);
        // And goes on reading it, whatever the program can do later
        install(gate, { watch: program({ "lighting.state": {} }) });
        assert.deepEqual(pausedBy("board"), []);
    });
});

describe("An app from before its program could change something", () => {
    /** Shows what the program sends, and wyco builds it again once the program changes the light. */
    async function renewed(show: string) {
        const source = `
import { useEffect, useState } from "react";
import { watch } from "@wyco/units";
export default function View() {
    const [text, setText] = useState("");
    useEffect(() => { const sub = watch().subscribe((sent) => setText(${show})); return () => sub.unsubscribe(); }, []);
    return <p>{text}</p>;
}`;
        const made = setup();
        install(made.gate, { board: view({ watch: {} }) }, source);
        install(made.gate, { watch: program({ "lighting.state": {}, ...LIGHT }) });
        const { slot } = made.gate.getUnit("board")!;
        assert.equal(slot.pausedBy.length, 1);
        await new SubmissionQueue(made.gate).renewAll();
        return { ...made, slot };
    }

    it("goes on by itself and only reads, if its code can handle that the program is off", async () => {
        const { slot, started, follow } = await renewed('sent?.text ?? "off"');
        assert.deepEqual([slot.pausedBy, slot.waiting], [[], null]);
        assert.deepEqual([follow("board", "watch"), started], [[null], []]);
        assert.equal(follow("board", startId("watch")), "FORBIDDEN_CAPABILITY");
    });

    it("stays paused otherwise", async () => {
        const { slot } = await renewed("sent.text");
        assert.deepEqual([slot.pausedBy.length, slot.waiting], [1, null]);
    });
});

describe("An agent that calls a program", () => {
    it("only reads one that can change something, without a question", async () => {
        const { gate, sent, started } = setup();
        const call = () => gate.calls.invokeAsAgent({ capabilityId: "mode", channel: "agent", input: {}, purpose: "See it" });
        const off = await call();
        assert.deepEqual([off.status, "code" in off && off.code], ["error", "NOT_RUNNING"]);
        sent.next({ text: "blue" });
        const on = await call();
        assert.deepEqual([on.status, "signal" in on && on.signal?.value], ["ok", { text: "blue" }]);
        assert.deepEqual([started, gate.approvals.list()], [[], []]);
    });

    it("learns nothing about whether one runs that can read private data", async () => {
        const { gate } = setup();
        gate.registry.register(
            {
                ...gate.registry.get("lighting.state")!.descriptor,
                id: "bank.read",
                server_id: "bank",
                labels: ["sensitive"],
            },
            async () => "",
        );
        install(gate, { mode: program({ ...LIGHT, "bank.read": {} }, { output: { shape: "stream", schema: TEXT } }) });
        const res = await gate.calls.invokeAsAgent({ capabilityId: "mode", channel: "agent", input: {}, purpose: "See it" });
        assert.equal(res.status, "awaiting_approval");
        await new Promise((resolve) => setTimeout(resolve, 5));
        const [request] = gate.approvals.list();
        assert.equal(request!.status, "awaiting_release", "the user sees it first");
    });
});
