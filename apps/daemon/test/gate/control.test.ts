import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { inControlId, runsPerCall, startId, takeControlId, type ReportedPress } from "@wyco/core/shell";
import { NEVER } from "rxjs";
import {
    DaemonAuth,
    DeviceChoices,
    WycoGate,
    createDaemonApp,
    environmentToSave,
    generateDeclarations,
    type Handover,
} from "../../dist/exports.js";
import {
    connectLight,
    environmentOf,
    install,
    openPage,
    pressed,
    program,
    runner,
    view,
    type LightOptions,
    type Units,
} from "../helpers.ts";

const LIGHT = { "lighting.color": {} };
/** For a program that changes the light. */
const START = { start: true };
/** A program that runs once for each call. */
const RUN = { input: { type: "object" } };
const APPS = { cpu: program(LIGHT), build: program(LIGHT), clock: program(LIGHT), modes: view(LIGHT), other: view(LIGHT) };
const REFUSED = "NOT_IN_CONTROL";

const settled = () => new Promise((resolve) => setTimeout(resolve, 5));

/** wyco with a made-up light, which says what became of it. */
function setup(units: Units = APPS, over: LightOptions = {}) {
    const gate = new WycoGate({ deviceChoices: over.choices });
    gate.runUnitsWith(runner(() => NEVER));
    const { control, log, color } = connectLight(gate, over);
    install(gate, units);

    /** Starts an app: opens the view, or runs the program. */
    const start = (unitId: string, caller?: string, agentStart?: "allowed" | "unasked") => {
        const running = caller === undefined ? undefined : gate.calls.callerOf(caller)!;
        const { id: sessionId } = gate.calls.openSession(unitId, undefined, running, agentStart);
        const follow = (capabilityId: string, press?: ReportedPress, heard: unknown[] = []) => {
            const res = gate.calls.callAsUnit({ sessionId, capabilityId, input: {}, press });
            assert.ok(res.status === "ok", JSON.stringify(res));
            const following = res.signal$.subscribe(({ value }) => heard.push(value));
            return () => following.unsubscribe();
        };
        const heard: unknown[] = [];
        return {
            sessionId,
            heard,
            /** Calls `takeControl()`. */
            listen: (number?: number) => follow(takeControlId("lighting"), pressed(number), heard),
            /** Calls `inControl()`. */
            look: (number?: number) => follow(inControlId("lighting"), pressed(number), heard),
            /** Runs a unit. One that all share has to be started on purpose. */
            use: (unit: string, number?: number, msAgo?: number) => {
                const isPerCall = runsPerCall(gate.getUnit(unit)!.active!.manifest);
                return follow(isPerCall ? unit : startId(unit), pressed(number, msAgo));
            },
            /** `msAgo` is for a press that the view follows only now. */
            set: async (to: string, number?: number, msAgo?: number) => {
                const press = pressed(number, msAgo);
                const params = { sessionId, capabilityId: "lighting.color", input: { to }, press };
                const { status, code } = await gate.calls.invokeAsUnit(params);
                return code ?? status;
            },
            /** The user presses something, and the view makes no call because of that. */
            press: (number: number, msAgo?: number) => gate.calls.pressIn(sessionId, pressed(number, msAgo)!),
            stop: () => gate.calls.endSession(sessionId),
        };
    };
    /** The apps that use the light, the one that has it first. */
    const stack = () => control.status().stack.map((place) => place.unit_id ?? "an agent");
    const has = () => stack()[0] ?? null;
    /** The apps that wyco asks the user about. */
    const asked = () => control.status().asking.map((question) => question.unit_id);
    const answer = (unitId: string, handover: Handover) =>
        control.answer(control.status().asking.find((question) => question.unit_id === unitId)!.id, handover);
    /** Drops the apps above this one. */
    const goBackTo = (unitId: string) =>
        control.returnTo(control.status().stack.find((place) => place.unit_id === unitId)!.id);
    return { gate, control, start, log, color, stack, has, asked, answer, goBackTo };
}

describe("The light", () => {
    it("goes to the first app that changes it, and is as before once that ends", async () => {
        const { start, has, asked, color, log } = setup();
        const cpu = start("cpu");
        assert.equal(has(), null);
        assert.equal(await cpu.set("blue"), "ok");
        assert.deepEqual([has(), asked()], ["cpu", []]);
        assert.equal(await cpu.set("red"), "ok");
        cpu.stop();
        await settled();
        assert.deepEqual([has(), color()], [null, "white"]);
        assert.deepEqual(log, ["save white", "restore white"]);
    });

    it("stays with it while another app wants it, and the user is asked once", async () => {
        const { start, stack, has, asked, answer, color, gate, control } = setup();
        const [cpu, build] = [start("cpu"), start("build")];
        await cpu.set("blue");
        assert.equal(await build.set("yellow"), REFUSED);
        assert.deepEqual([has(), color(), asked()], ["cpu", "blue", ["build"]]);
        await build.set("yellow");
        assert.deepEqual(asked(), ["build"]);

        assert.equal(answer("build", "no"), true);
        assert.equal(await build.set("yellow"), REFUSED);
        assert.deepEqual([stack(), asked()], [["cpu", "build"], []], "it waits until the first is done");
        const denied = gate.audit.list({ outcome: "denied" });
        assert.deepEqual([denied.length, denied[0].actor_id, denied[0].details?.reason], [3, "build", "not_in_control"]);

        // A new run may ask again
        build.stop();
        await start("build").set("yellow");
        assert.deepEqual([stack(), asked()], [["cpu"], ["build"]]);
        const next = start("build");
        await next.set("yellow");
        const question = control.status().asking.at(-1);
        await next.set("yellow");
        assert.deepEqual(control.status().asking.at(-1), question, "the user may be about to answer it");
    });

    it("is free for whoever wants it once the first app ends", async () => {
        const { start, has, asked, color } = setup();
        const [cpu, build] = [start("cpu"), start("build")];
        await cpu.set("blue");
        await build.set("yellow");
        cpu.stop();
        assert.deepEqual([has(), asked()], [null, []]);
        assert.equal(await build.set("yellow"), "ok");
        build.stop();
        await settled();
        assert.equal(color(), "white");
    });

    it("can always be read", async () => {
        const { start, gate, asked } = setup({ ...APPS, reader: view({ "lighting.state": {} }) });
        await start("cpu").set("blue");
        const { sessionId } = start("reader");
        const read = await gate.calls.invokeAsUnit({ sessionId, capabilityId: "lighting.state", input: {} });
        assert.equal(read.signal?.value, "blue");
        assert.deepEqual(asked(), []);
    });

    it("is saved before the first change", async () => {
        let save = () => {};
        const saving = new Promise<string>((resolve) => (save = () => resolve("white")));
        const { start, color, log } = setup(APPS, { device: { save: () => saving } });
        const cpu = start("cpu");
        const change = cpu.set("red");
        await settled();
        assert.equal(color(), "white");
        save();
        assert.equal(await change, "ok");
        assert.equal(color(), "red");
        cpu.stop();
        await settled();
        assert.deepEqual([color(), log], ["white", ["restore white"]]);
    });

    it("can be changed even if it can't be saved", async (t) => {
        t.mock.method(console, "error", () => {});
        const { start, log, color } = setup(APPS, { device: { save: () => Promise.reject(new Error("no answer")) } });
        const cpu = start("cpu");
        assert.equal(await cpu.set("red"), "ok");
        cpu.stop();
        await settled();
        assert.deepEqual([color(), log], ["red", []]);
        assert.equal(await start("build").set("yellow"), "ok");
    });
});

describe("Handing the light over", () => {
    it("lends it until the other app is done, and then the first goes on where it was", async () => {
        const { start, stack, asked, answer, color } = setup();
        const [cpu, build] = [start("cpu"), start("build")];
        await cpu.set("blue");
        await build.set("yellow");
        answer("build", "until_done");
        assert.deepEqual([stack(), asked()], [["build", "cpu"], []]);
        assert.equal(await build.set("yellow"), "ok");
        assert.equal(await cpu.set("red"), REFUSED);
        assert.deepEqual(asked(), [], "it gets it back without asking");

        build.stop();
        await settled();
        assert.deepEqual([stack(), color()], [["cpu"], "blue"]);
        assert.equal(await cpu.set("red"), "ok");
        cpu.stop();
        await settled();
        assert.equal(color(), "white");
    });

    it("gives it to an app after all others, if the user says not now", async () => {
        const { start, stack, asked, answer, color } = setup();
        const [cpu, build, clock] = [start("cpu"), start("build"), start("clock")];
        await cpu.set("blue");
        await build.set("yellow");
        answer("build", "no");
        await clock.set("green");
        answer("clock", "no");
        assert.deepEqual(stack(), ["cpu", "build", "clock"], "in the order in which they came");

        cpu.stop();
        await settled();
        assert.deepEqual([stack(), color()], [["build", "clock"], "white"]);
        assert.equal(await build.set("yellow"), "ok");
        assert.equal(await clock.set("green"), REFUSED);
        build.stop();
        assert.equal(await clock.set("green"), "ok");
        clock.stop();
        await settled();
        assert.deepEqual([stack(), asked(), color()], [[], [], "white"]);
    });

    it("ends the hour also for what worked for the app, and in its other window", async (t) => {
        t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
        const { start, stack, asked, answer, control } = setup({ ...APPS, board: view({ ...LIGHT, clock: START }) });
        const [cpu, board, second, clock] = [start("cpu"), start("board"), start("board"), start("clock")];
        await cpu.set("blue");
        await second.set("dim", 1);
        await start("modes").set("party", 2);
        second.stop();
        await board.set("dim");
        assert.deepEqual([stack(), asked()], [["modes", "board", "cpu"], []], "it gets the place of the other window");
        control.returnTo(control.status().stack[2]!.id);

        const third = start("board");
        third.use("clock");
        await third.set("dim");
        answer("board", "one_hour");
        assert.equal(await clock.set("green"), "ok");
        t.mock.timers.tick(61 * 60_000);
        assert.deepEqual([await third.set("dim"), await clock.set("green")], [REFUSED, REFUSED]);
        assert.deepEqual([stack(), asked()], [["cpu"], []]);
    });

    it("lends it for an hour, also if the computer slept", async (t) => {
        // Two clocks, because timers stand still while the computer sleeps
        t.mock.timers.enable({ apis: ["setTimeout"] });
        let now = 1_000_000;
        t.mock.method(Date, "now", () => now);
        const pass = (ms: number) => {
            now += ms;
            t.mock.timers.tick(ms);
        };
        const { start, stack, has, asked, answer, control } = setup();
        const [cpu, build] = [start("cpu"), start("build")];
        await cpu.set("blue");
        await build.set("yellow");
        answer("build", "one_hour");
        assert.equal(control.status().stack[0].until, now + 60 * 60_000);
        for (let minutes = 0; minutes < 59; minutes++) {
            pass(60_000);
        }
        assert.equal(has(), "build");
        pass(60_000);
        assert.deepEqual([stack(), control.status().stack[0].until], [["cpu"], null]);
        assert.equal(await build.set("yellow"), REFUSED);
        assert.deepEqual([stack(), asked()], [["cpu"], []], "an hour is an hour");
        cpu.stop();
        assert.equal(await build.set("yellow"), REFUSED, "also if nobody else has it");

        const [first, second] = [start("cpu"), start("build")];
        await first.set("blue");
        await second.set("yellow");
        answer("build", "one_hour");
        now += 90 * 60_000;
        pass(30_000);
        assert.equal(has(), "cpu");
    });

    it("goes back through several apps, whichever ends first", async () => {
        const { start, has, stack, answer, color } = setup();
        const [cpu, build, clock] = [start("cpu"), start("build"), start("clock")];
        await cpu.set("blue");
        await build.set("yellow");
        answer("build", "until_done");
        await build.set("yellow");
        await clock.set("green");
        answer("clock", "until_done");
        await clock.set("green");
        assert.deepEqual(stack(), ["clock", "build", "cpu"], "the last one first");

        build.stop();
        assert.equal(has(), "clock");
        clock.stop();
        await settled();
        assert.deepEqual([has(), color()], ["cpu", "blue"]);
    });

    it("goes back to how it was at first, also if an app in between is done with it", async () => {
        const { start, has, answer, color } = setup();
        const [cpu, build, clock] = [start("cpu"), start("build"), start("clock")];
        await cpu.set("blue");
        const leave = build.listen();
        answer("build", "until_done");
        await build.set("yellow");
        await clock.set("green");
        answer("clock", "until_done");
        leave();
        clock.stop();
        await settled();
        assert.deepEqual([has(), color()], ["cpu", "blue"]);
    });

    it("keeps the place of an app that is updated meanwhile, but not for good", async () => {
        const { start, stack, asked, answer } = setup();
        const [cpu, build] = [start("cpu"), start("build")];
        await cpu.set("blue");
        await build.set("yellow");
        answer("build", "until_done");
        cpu.stop();
        assert.deepEqual(stack(), ["build"]);
        const again = start("cpu");
        assert.equal(await again.set("blue"), REFUSED);
        assert.deepEqual([stack(), asked()], [["build", "cpu"], []]);
        again.stop();
        build.stop();
        assert.equal(await start("clock").set("green"), "ok");
        assert.deepEqual(stack(), ["clock"]);
    });

    it("always lets an app interrupt another one, if the user says so, until they take that back", async () => {
        const { start, has, asked, answer, control } = setup();
        const cpu = start("cpu");
        await cpu.set("blue");
        const build = start("build");
        await build.set("yellow");
        answer("build", "always");
        assert.equal(has(), "build");
        build.stop();

        const again = start("build");
        assert.equal(await again.set("yellow"), "ok");
        assert.deepEqual([has(), asked()], ["build", []]);
        // Not the other way round, and not another app
        await cpu.set("red");
        await start("clock").set("green");
        assert.deepEqual([has(), asked()], ["build", ["clock"]]);
        again.stop();

        control.dropPriority({ unit_id: "build", over: "cpu" });
        assert.equal(await start("build").set("yellow"), REFUSED);
        assert.deepEqual([has(), control.status().priorities], ["cpu", []]);
    });

    it("doesn't end up in a circle if two apps may always interrupt each other", async () => {
        const { start, has, answer } = setup();
        const [cpu, build] = [start("cpu"), start("build")];
        cpu.listen();
        await settled();
        await build.set("yellow");
        answer("build", "always");
        build.stop();
        cpu.stop();
        const [second, first] = [start("cpu"), start("build")];
        first.listen();
        second.listen();
        await settled();
        answer("cpu", "always");
        assert.equal(has(), "cpu");
        await settled();
        assert.deepEqual([first.heard.at(-1), second.heard.at(-1)], [false, true]);
    });

    it("forgets what the user said about an app that they remove", async () => {
        const { gate, start, answer, control } = setup();
        await start("cpu").set("blue");
        await start("build").set("yellow");
        answer("build", "always");
        assert.equal(control.status().priorities.length, 1);
        gate.removeUnit("cpu");
        assert.deepEqual(control.status().priorities, []);
    });

    it("has no answer to give once the app doesn't want it any more", async () => {
        const { start, control, stack } = setup();
        const [cpu, build] = [start("cpu"), start("build")];
        await cpu.set("blue");
        await build.set("yellow");
        const [{ id }] = control.status().asking;
        build.stop();
        assert.equal(control.answer(id, "until_done"), false);
        assert.deepEqual(stack(), ["cpu"]);
    });
});

describe("What an app uses", () => {
    const UNITS = { ...APPS, board: view({ ...LIGHT, cpu: START }) };

    it("may change the light for it, for as long as it uses that", async () => {
        const { start, has, asked, stack } = setup(UNITS);
        const [board, cpu] = [start("board"), start("cpu")];
        await board.set("dim");
        assert.equal(await cpu.set("blue"), REFUSED);

        const leave = board.use("cpu");
        assert.deepEqual([await cpu.set("blue"), await board.set("dim")], ["ok", "ok"]);
        assert.deepEqual([has(), asked()], ["board", []]);

        // It usually ends right after this, so nobody asks, and the user doesn't have to know
        leave();
        assert.equal(await cpu.set("red"), REFUSED);
        assert.deepEqual([stack(), asked()], [["board"], []]);
        board.stop();
        assert.equal(await cpu.set("red"), "ok");
    });

    it("may do so through another program as well", async () => {
        const { start, has } = setup({ ...APPS, relay: program({ cpu: START }, { output: { shape: "stream", schema: {} } }), board: view({ ...LIGHT, relay: START }) });
        const [board, relay, cpu] = [start("board"), start("relay"), start("cpu")];
        await board.set("dim");
        relay.use("cpu");
        assert.equal(await cpu.set("blue"), REFUSED);
        board.use("relay");
        assert.equal(await cpu.set("blue"), "ok");
        assert.equal(has(), "board");
    });

    it("has the light itself if the app that uses it doesn't", async () => {
        const { start, has, asked } = setup(UNITS);
        const [board, cpu] = [start("board"), start("cpu")];
        board.use("cpu");
        await cpu.set("blue");
        assert.equal(has(), "cpu");
        assert.equal(await board.set("dim"), REFUSED);
        assert.deepEqual(asked(), ["board"]);
    });

    it("changes it as the app itself, in a run for one call", async () => {
        const units = { ...APPS, flash: program(LIGHT, RUN), board: view({ ...LIGHT, flash: {} }) };
        const { start, has, asked, answer } = setup(units);
        const board = start("board");
        const flash = start("flash", board.sessionId);
        assert.deepEqual([await flash.set("red"), await board.set("blue")], ["ok", "ok"]);
        assert.equal(has(), "board");
        await start("build").set("yellow");
        answer("build", "until_done");
        assert.deepEqual([await flash.set("red"), await board.set("blue")], [REFUSED, REFUSED]);
        assert.deepEqual(asked(), []);
    });
});

it("A run that an agent starts has nothing to do with a view that uses the same unit", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const { start } = setup({ ...APPS, flash: program(LIGHT, RUN), board: view({ ...LIGHT, flash: {} }) });
    const board = start("board");
    await board.set("dim");
    board.use("flash");
    const flash = start("flash");
    t.mock.timers.tick(6000);
    assert.equal(await flash.set("red"), REFUSED);
});

describe("A light that doesn't respond", () => {
    it("is why an app waits, and the user hears that", async (t) => {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        const settledNow = () => new Promise((resolve) => setImmediate(resolve));
        let answer = (_: unknown) => {};
        const save = () => new Promise((resolve) => (answer = resolve));
        const { start, control } = setup(APPS, { device: { save } });
        const problem = () => control.status().problem;
        let changes = 0;
        control.changes$.subscribe(() => changes++);

        const board = start("modes");
        board.listen();
        await settledNow();
        t.mock.timers.tick(1999);
        assert.equal(problem(), null, "a moment is nothing to worry about");
        const before = changes;
        t.mock.timers.tick(1);
        assert.deepEqual([problem(), changes], ["wyco is still waiting for an answer", before + 1]);
        assert.deepEqual(board.heard, [false]);

        answer("white");
        await settledNow();
        assert.deepEqual([problem(), board.heard], [null, [false, true]]);

        // One that answers in time is no problem later either
        control.clear();
        start("cpu").listen();
        await settledNow();
        answer("white");
        await settledNow();
        t.mock.timers.tick(5000);
        assert.equal(problem(), null);
    });

    it("says what is wrong until a change goes through", async (t) => {
        t.mock.method(console, "error", () => {});
        let works = false;
        const save = async () => {
            if (!works) {
                throw new Error("No relay");
            }
            return "white";
        };
        const { start, control } = setup(APPS, { device: { save } });
        const problem = () => control.status().problem;
        const [cpu, modes] = [start("cpu"), start("modes")];
        cpu.listen();
        await settled();
        assert.equal(problem(), "No relay");
        cpu.stop();
        await settled();
        assert.equal(problem(), "No relay", "with nothing to put back, wyco didn't try again");
        assert.equal(await modes.set("blue"), "ok");
        assert.equal(problem(), null);

        modes.stop();
        works = true;
        start("cpu").listen();
        await settled();
        assert.equal(problem(), null);
    });

    it("says so as well if it can't be set back", async (t) => {
        t.mock.method(console, "error", () => {});
        const restore = () => Promise.reject(new Error("No relay"));
        const { start, control } = setup(APPS, { device: { restore } });
        const cpu = start("cpu");
        await cpu.set("blue");
        cpu.stop();
        await settled();
        assert.equal(control.status().problem, "No relay");
    });
});

describe("takeControl() in the code of an app", () => {
    it("says when it is its turn, and gives the light back before the app ends", async () => {
        const { start, has, color } = setup();
        const [cpu, build] = [start("cpu"), start("build")];
        const leave = build.listen();
        await settled();
        assert.deepEqual([has(), build.heard], ["build", [false, true]]);
        await build.set("yellow");
        cpu.listen();
        await settled();
        assert.deepEqual(cpu.heard, [false]);

        leave();
        await settled();
        assert.deepEqual([has(), cpu.heard, color()], ["cpu", [false, true], "white"]);
    });

    it("hears when the user lends the light to another app, and when it is back", async () => {
        const { start, answer } = setup();
        const [cpu, build] = [start("cpu"), start("build")];
        cpu.listen();
        await settled();
        const leave = build.listen();
        answer("build", "until_done");
        await settled();
        assert.deepEqual([cpu.heard, build.heard], [[false, true, false], [false, true]]);
        leave();
        await settled();
        assert.deepEqual(cpu.heard, [false, true, false, true]);
    });

    it("says so only once the light is saved", async () => {
        let save = () => {};
        const saving = new Promise<string>((resolve) => (save = () => resolve("white")));
        const { start } = setup(APPS, { device: { save: () => saving } });
        const cpu = start("cpu");
        cpu.listen();
        await settled();
        assert.deepEqual(cpu.heard, [false]);
        save();
        await settled();
        assert.deepEqual(cpu.heard, [false, true]);
    });

    it("asks again for the next thing if the user allowed the last one", async () => {
        const { start, stack, asked, answer } = setup();
        const [cpu, build] = [start("cpu"), start("build")];
        await cpu.set("blue");
        const leave = build.listen();
        answer("build", "until_done");
        assert.deepEqual(stack(), ["build", "cpu"]);
        leave();
        build.listen();
        assert.deepEqual([stack(), asked()], [["cpu"], ["build"]]);
    });

    it("asks the user only while it is followed, and not again after a no", async () => {
        const { start, stack, asked, answer } = setup();
        const [cpu, build] = [start("cpu"), start("build")];
        await cpu.set("blue");
        const leave = build.listen();
        assert.deepEqual(asked(), ["build"]);
        leave();
        assert.deepEqual(asked(), []);
        const leaveAgain = build.listen();
        answer("build", "no");
        assert.deepEqual(stack(), ["cpu", "build"]);
        leaveAgain();
        assert.deepEqual(stack(), ["cpu"]);
        build.listen();
        assert.deepEqual([stack(), asked()], [["cpu", "build"], []]);
    });

    it("is only there for units that change the light", async () => {
        const { gate, start } = setup({ ...APPS, reader: view({ "lighting.state": {} }) });
        const { sessionId } = start("reader");
        const res = gate.calls.callAsUnit({ sessionId, capabilityId: "lighting.control", input: {} });
        assert.equal(res.status === "error" && res.code, "FORBIDDEN_CAPABILITY");
    });
});

describe("inControl() in the code of an app", () => {
    it("says whose turn it is, and never asks for the light", async () => {
        const { start, stack, asked, answer } = setup();
        const [cpu, build] = [start("cpu"), start("build")];
        build.look();
        assert.deepEqual([build.heard, stack(), asked()], [[false], [], []]);
        cpu.look();
        await cpu.set("blue");
        assert.deepEqual([cpu.heard, build.heard, asked()], [[false, true], [false], []]);

        assert.equal(await build.set("yellow"), REFUSED);
        answer("build", "until_done");
        assert.deepEqual([cpu.heard, build.heard], [[false, true, false], [false, true]]);
        build.stop();
        assert.deepEqual(cpu.heard, [false, true, false, true]);
    });

    it("tells a view that another app took over from what the user chose there", async () => {
        const { start, control } = setup();
        const [modes, other] = [start("modes"), start("other")];
        modes.look();
        await modes.set("party", 1);
        await other.set("violet", 1);
        assert.deepEqual(modes.heard, [false, true, false]);
        other.stop();
        control.lock(null);
        control.unlock();
        assert.deepEqual(modes.heard, [false, true, false, true, false, true]);
    });

    it("doesn't count for a press, and leaving it gives nothing back", async () => {
        const { start, stack, color } = setup();
        const [modes, other] = [start("modes"), start("other")];
        await modes.set("party", 1);
        other.look(1);
        other.press(2);
        assert.deepEqual([stack(), other.heard], [["modes"], [false]]);

        const leave = modes.look();
        leave();
        await settled();
        assert.deepEqual([stack(), color()], [["modes"], "party"]);
    });

    it("says the same to a program while it works for the app in control", async () => {
        const { start, stack } = setup({ ...APPS, board: view({ ...LIGHT, cpu: START }) });
        const [board, cpu] = [start("board"), start("cpu")];
        cpu.look();
        await board.set("warm", 1);
        const leave = board.use("cpu");
        assert.deepEqual([cpu.heard, stack()], [[false, true], ["board"]]);
        leave();
        assert.deepEqual(cpu.heard, [false, true, false]);
    });

    it("says no to a program that the app in control only reads", async () => {
        const { gate, start, stack, asked } = setup({ ...APPS, board: view({ ...LIGHT, cpu: {} }) });
        const [board, cpu] = [start("board"), start("cpu")];
        cpu.look();
        await board.set("warm", 1);
        const res = gate.calls.callAsUnit({ sessionId: board.sessionId, capabilityId: "cpu", input: {}, press: pressed(2) });
        assert.ok(res.status === "ok");
        res.signal$.subscribe();
        assert.deepEqual([cpu.heard, stack()], [[false], ["board"]]);
        assert.equal(await cpu.set("blue"), REFUSED);
        assert.deepEqual(asked(), ["cpu"]);
    });

    it("is only there for units that change the light", () => {
        const { gate, start } = setup({ ...APPS, reader: view({ "lighting.state": {} }) });
        const { sessionId } = start("reader");
        const res = gate.calls.callAsUnit({ sessionId, capabilityId: inControlId("lighting"), input: {} });
        assert.equal(res.status === "error" && res.code, "FORBIDDEN_CAPABILITY");
    });
});

describe("What the user presses in a view", () => {
    it("goes on top without a question, and the next app takes over once the view closes", async () => {
        const { start, stack, asked, color, log } = setup();
        const [cpu, modes] = [start("cpu"), start("modes")];
        await cpu.set("blue");
        assert.equal(await modes.set("warm", 1), "ok");
        assert.equal(await cpu.set("red"), REFUSED);
        assert.deepEqual([stack(), asked()], [["modes", "cpu"], []]);

        modes.stop();
        await settled();
        assert.deepEqual([stack(), color()], [["cpu"], "blue"]);
        assert.equal(await cpu.set("red"), "ok");
        assert.deepEqual(log, ["save white", "save blue", "restore blue"]);
    });

    it("stays after the view has closed if no other app goes on", async () => {
        const { start, stack, color } = setup();
        const [modes, cpu] = [start("modes"), start("cpu")];
        await modes.set("warm", 1);
        modes.stop();
        await settled();
        assert.deepEqual([stack(), color()], [[], "warm"]);

        // Also under an app that ends after it
        const again = start("modes");
        await again.set("dim", 1);
        await cpu.set("blue");
        assert.equal(await start("other").set("violet", 1), "ok");
        assert.deepEqual(stack(), ["other", "modes"]);
    });

    it("stays also if apps above and below it end first", async () => {
        const { start, stack, answer, color } = setup();
        const [cpu, modes, build] = [start("cpu"), start("modes"), start("build")];
        await cpu.set("blue");
        await modes.set("warm", 1);
        await build.set("yellow");
        answer("build", "until_done");
        await build.set("yellow");
        assert.deepEqual(stack(), ["build", "modes", "cpu"]);
        cpu.stop();
        modes.stop();
        build.stop();
        await settled();
        assert.deepEqual([stack(), color()], [[], "warm"]);
    });

    it("moves an app up that is already in the stack", async () => {
        const { start, stack, color, goBackTo } = setup();
        let modes = start("modes");
        const other = start("other");
        await modes.set("party", 1);
        await other.set("violet", 1);
        await modes.set("dim", 2);
        assert.deepEqual(stack(), ["modes", "other"]);
        await modes.set("warm", 3);
        assert.deepEqual(stack(), ["modes", "other"]);
        modes.stop();
        await settled();
        assert.deepEqual([stack(), color()], [["other"], "violet"]);
        modes = start("modes");
        await modes.set("dim", 4);
        await other.set("red", 5);
        await modes.set("warm", 6);
        goBackTo("other");
        await settled();
        assert.deepEqual([stack(), color()], [["other"], "red"], "it has no second place");
        assert.equal(await modes.set("dim"), REFUSED);
    });

    it("lets an app that is done ask again once it needs the light for something new", async () => {
        const { start, stack, asked, answer, color } = setup();
        const [build, modes] = [start("build"), start("modes")];
        const leave = build.listen();
        await build.set("yellow");
        await modes.set("warm", 1);
        assert.deepEqual(stack(), ["modes", "build"]);
        leave();
        assert.deepEqual(stack(), ["modes"]);
        build.listen();
        assert.deepEqual([stack(), asked()], [["modes"], ["build"]]);
        answer("build", "until_done");
        await settled();
        assert.deepEqual([stack(), color()], [["build", "modes"], "warm"]);
    });

    it("lets the view go on without a press, until another one gets the light", async (t) => {
        t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
        const { start, stack, asked } = setup();
        const [modes, other] = [start("modes"), start("other")];
        await modes.set("warm", 1);
        t.mock.timers.tick(60_000);
        assert.equal(await modes.set("dim"), "ok");
        assert.equal(await other.set("red"), REFUSED);
        assert.deepEqual(asked(), ["other"]);
        assert.equal(await other.set("red", 1), "ok");
        assert.equal(await modes.set("dim"), REFUSED);
        assert.deepEqual([stack(), asked()], [["other", "modes"], []]);
    });

    it("doesn't count any more once the user handed the light over", async () => {
        const { start, has, answer, color } = setup();
        const [modes, cpu, other] = [start("modes"), start("cpu"), start("other")];
        await modes.set("blue", 2, 1000);
        await cpu.set("red");
        answer("cpu", "until_done");
        await cpu.set("red");
        assert.equal(await modes.set("dim", 2), REFUSED);
        assert.equal(await modes.set("dim", 1), REFUSED, "a call from before that arrives late");
        // Nor does one that the view follows only now
        assert.equal(await other.set("dim", 1, 500), REFUSED);
        assert.deepEqual([has(), color()], ["cpu", "red"]);
        assert.equal(await modes.set("warm", 3), "ok");
        assert.equal(has(), "modes");
    });

    it("doesn't count any more once an app got the light that may always interrupt", async () => {
        const { start, has, answer } = setup();
        const [modes, cpu] = [start("modes"), start("cpu")];
        await modes.set("blue", 1);
        await cpu.set("red");
        answer("cpu", "always");
        cpu.stop();
        await modes.set("warm", 2);
        await start("cpu").set("red");
        assert.equal(has(), "cpu");
        assert.equal(await modes.set("dim", 2), REFUSED);
    });

    it("counts more than what an app did by itself meanwhile", async () => {
        const { start, stack } = setup();
        const [modes, cpu] = [start("modes"), start("cpu")];
        await cpu.set("blue");
        assert.equal(await modes.set("warm", 1, 100), "ok");
        assert.deepEqual(stack(), ["modes", "cpu"]);
    });

    it("counts for 5 seconds in the runs that the view starts", async (t) => {
        t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
        const { start } = setup({ ...APPS, flash: program(LIGHT, RUN), board: view({ flash: {} }) });
        await start("cpu").set("blue");
        const late = start("board");
        late.use("flash", 1);
        t.mock.timers.tick(6000);
        assert.equal(await start("flash", late.sessionId).set("red"), REFUSED);
        const slow = start("board");
        slow.use("flash", 1, 4000);
        t.mock.timers.tick(2000);
        assert.equal(await start("flash", slow.sessionId).set("red"), REFUSED, "since the press, not the call");

        const board = start("board");
        board.use("flash", 1);
        t.mock.timers.tick(4000);
        assert.equal(await start("flash", board.sessionId).set("red"), "ok");
    });

    it("counts for a program that the view begins to use with it", async (t) => {
        t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
        const { start, stack, asked, color } = setup({ ...APPS, board: view({ ...LIGHT, cpu: START }) });
        const [board, cpu, build] = [start("board"), start("cpu"), start("build")];
        await build.set("yellow");
        const leave = board.use("cpu", 1);
        assert.equal(await cpu.set("blue"), "ok");
        assert.equal(await board.set("blue", 1), "ok");
        assert.deepEqual([stack(), asked()], [["board", "build"], []], "they are one app for the user");
        t.mock.timers.tick(60_000);
        assert.equal(await board.set("dim"), "ok");

        // What the user sets then is not overwritten by a program that they started before
        assert.equal(await board.set("warm", 2), "ok");
        assert.equal(await cpu.set("red"), REFUSED);
        assert.deepEqual([color(), stack(), asked()], ["warm", ["board", "build"], []]);
        leave();
        const leaveAgain = board.use("cpu", 3);
        assert.equal(await cpu.set("red"), "ok");
        assert.deepEqual(stack(), ["board", "build"]);
        leaveAgain();
        await settled();
        assert.deepEqual([color(), stack()], ["warm", ["board", "build"]], "as before that program");
        board.stop();
        await settled();
        assert.deepEqual([color(), stack()], ["yellow", ["build"]]);
    });

    it("counts for a program that also runs for itself, and keeps its place there", async () => {
        const { start, stack, asked, color } = setup({ ...APPS, board: view({ ...LIGHT, cpu: START }) });
        const [board, cpu, modes] = [start("board"), start("cpu"), start("modes")];
        await cpu.set("blue");
        await modes.set("party", 1);
        const leave = board.use("cpu", 1);
        assert.equal(await cpu.set("red"), "ok");
        assert.deepEqual(stack(), ["board", "modes", "cpu"]);
        leave();
        await settled();
        assert.deepEqual([stack(), color()], [["modes", "cpu"], "party"]);

        board.use("cpu", 2);
        await cpu.set("red");
        await board.set("warm", 3);
        assert.equal(await cpu.set("green"), REFUSED);
        assert.deepEqual([stack(), asked()], [["board", "modes", "cpu"], []]);
        board.stop();
        modes.stop();
        await settled();
        assert.deepEqual([stack(), color()], [["cpu"], "blue"]);
        assert.equal(await cpu.set("green"), "ok");
    });

    it("counts for a program only until that ends", async () => {
        const { start, stack, color } = setup({ ...APPS, board: view({ cpu: START }) });
        const [board, cpu, build] = [start("board"), start("cpu"), start("build")];
        await build.set("yellow");
        board.use("cpu", 1);
        await cpu.set("blue");
        assert.deepEqual(stack(), ["board", "build"]);
        cpu.stop();
        await settled();
        assert.deepEqual([stack(), color()], [["build"], "yellow"]);
    });

    it("counts for both if the view also sets the light itself with it", async () => {
        const { start, stack, asked } = setup({ ...APPS, board: view({ ...LIGHT, cpu: START }) });
        const [board, cpu] = [start("board"), start("cpu")];
        await start("build").set("yellow");
        await cpu.set("blue");
        assert.deepEqual(asked(), ["cpu"]);
        board.use("cpu", 1);
        assert.equal(await board.set("white", 1), "ok");
        assert.equal(await cpu.set("blue"), "ok");
        assert.deepEqual([stack(), asked()], [["board", "build"], []]);
    });

    it("doesn't stay if it was only for a while, or for a program", async () => {
        const { start, stack, color } = setup({ ...APPS, board: view({ ...LIGHT, cpu: START }) });
        const [other, board, cpu] = [start("other"), start("board"), start("cpu")];
        const leave = other.listen(1);
        await other.set("violet");
        leave();
        await settled();
        assert.deepEqual([stack(), color()], [[], "white"]);

        board.use("cpu", 2);
        await cpu.set("blue");
        assert.deepEqual(stack(), ["board"]);
        board.stop();
        await settled();
        assert.equal(color(), "white");
    });

    it("counts for a program with takeControl() until that is done", async () => {
        const { start, stack, color } = setup({ ...APPS, board: view({ ...LIGHT, build: START }) });
        const [cpu, board, build] = [start("cpu"), start("board"), start("build")];
        await cpu.set("blue");
        board.use("build", 1);
        const leave = build.listen();
        await build.set("yellow");
        assert.deepEqual(stack(), ["board", "cpu"]);
        leave();
        await settled();
        assert.deepEqual([stack(), color()], [["cpu"], "blue"]);
    });

    it("counts for one program and not for others that the view used before", async () => {
        const { start, stack, asked } = setup({ ...APPS, board: view({ ...LIGHT, cpu: START, clock: START }) });
        const [board, cpu, clock] = [start("board"), start("cpu"), start("clock")];
        board.use("clock");
        board.use("cpu", 1);
        assert.deepEqual([await cpu.set("blue"), await clock.set("green")], ["ok", REFUSED]);
        assert.deepEqual([stack(), asked()], [["board"], []], "nothing to ask, as it is the same app");
    });

    it("asks nothing about a program that the view no longer uses, as it is about to end", async () => {
        const { start, stack, asked } = setup({ ...APPS, board: view({ ...LIGHT, cpu: START, clock: START }) });
        const [board, cpu, clock] = [start("board"), start("cpu"), start("clock")];
        await board.set("dim", 1);
        const leaveClock = board.use("clock");
        assert.equal(await clock.set("green"), "ok");
        const leaveCpu = board.use("cpu", 2);
        assert.equal(await cpu.set("blue"), "ok");
        leaveClock();
        leaveCpu();
        await board.set("warm", 3);
        assert.deepEqual([await cpu.set("blue"), await clock.set("green")], [REFUSED, REFUSED]);
        assert.deepEqual([stack(), asked()], [["board"], []]);
    });

    it("asks nothing about it while another app has the light", async () => {
        const { start, stack, asked } = setup({ ...APPS, board: view({ ...LIGHT, cpu: START }) });
        const [board, cpu, modes] = [start("board"), start("cpu"), start("modes")];
        const leave = board.use("cpu", 1);
        assert.equal(await cpu.set("blue"), "ok");
        await modes.set("party", 2);
        assert.deepEqual(stack(), ["modes", "board"]);
        leave();
        assert.equal(await cpu.set("blue"), REFUSED);
        assert.deepEqual([stack(), asked()], [["modes"], []]);
    });

    it("asks nothing about such a program either if its app has closed, until the light is free", async () => {
        const { start, stack, asked } = setup({ ...APPS, board: view({ ...LIGHT, cpu: START, clock: START }) });
        const [build, board, cpu, clock] = [start("build"), start("board"), start("cpu"), start("clock")];
        await build.set("yellow");
        board.use("clock");
        await board.set("dim", 1);
        board.use("cpu", 2);
        await cpu.set("blue");
        board.stop();
        assert.equal(await cpu.set("blue"), REFUSED);
        assert.deepEqual([stack(), asked()], [["build"], []]);

        // Also if another app was above that one
        const [again, modes] = [start("board"), start("modes")];
        again.use("clock");
        await again.set("dim", 3);
        again.use("clock"); // Since the press, so that it may change the light
        assert.equal(await clock.set("green"), "ok");
        await modes.set("party", 4);
        again.stop();
        assert.equal(await clock.set("green"), REFUSED);
        modes.stop();
        assert.equal(await clock.set("green"), REFUSED);
        assert.deepEqual([stack(), asked()], [["build"], []]);
        build.stop();
        assert.equal(await clock.set("green"), "ok");
        assert.deepEqual(stack(), ["clock"]);
    });

    it("counts for a program that has the light already", async () => {
        const { start, stack } = setup({ ...APPS, board: view({ ...LIGHT, cpu: START }) });
        const [board, cpu] = [start("board"), start("cpu")];
        await cpu.set("blue");
        board.use("cpu", 1);
        assert.equal(await cpu.set("red"), "ok");
        assert.deepEqual(stack(), ["board", "cpu"], "the app of the press is on top");
    });

    it("gives the light only for a while to a view that says when it is done", async () => {
        const { start, has, asked, color } = setup();
        const [modes, build] = [start("modes"), start("build")];
        await build.set("yellow");
        const leave = modes.listen();
        assert.deepEqual(asked(), ["modes"]);
        assert.equal(await modes.set("violet", 1), "ok");
        await settled();
        assert.deepEqual([modes.heard.at(-1), asked()], [true, []]);
        assert.equal(await modes.set("pink", 2), "ok", "also if it already has the light");
        assert.equal(await build.set("red"), REFUSED);
        assert.deepEqual(asked(), [], "it goes on by itself");

        leave();
        await settled();
        assert.deepEqual([has(), color()], ["build", "yellow"]);
        assert.equal(await build.set("red"), "ok");
    });

    it("gives the light to a view that only asks for it with takeControl()", async () => {
        const { start, stack, asked, color } = setup();
        const [modes, other] = [start("modes"), start("other")];
        await modes.set("party", 1);
        const leave = other.listen(1);
        await settled();
        assert.deepEqual([stack(), other.heard.at(-1), asked()], [["other", "modes"], true, []]);
        await other.set("violet");
        leave();
        await settled();
        assert.deepEqual([stack(), color()], [["modes"], "party"]);
        assert.equal(await modes.set("party"), "ok", "what the user pressed there goes on");

        // The same press again is no new wish
        other.listen(1);
        assert.deepEqual([stack(), asked()], [["modes"], ["other"]]);
    });

    it("gives the light to a view that already waits for it", async () => {
        const { start, stack, has, asked } = setup();
        const [modes, other, idle] = [start("modes"), start("other"), start("other")];
        await modes.set("party", 1);
        const leave = other.listen();
        assert.deepEqual(asked(), ["other"]);
        idle.press(1);
        assert.equal(has(), "modes", "one that doesn't want the light");
        other.press(1);
        await settled();
        assert.deepEqual([stack(), other.heard.at(-1), asked()], [["other", "modes"], true, []]);

        other.press(2);
        assert.deepEqual(other.heard, [false, true], "it has the light already");
        leave();
        assert.deepEqual(stack(), ["modes"]);
        const late = start("other");
        late.listen();
        late.press(1, 1000);
        assert.equal(has(), "modes", "the user pressed that before");
    });

    it("doesn't change how long the user lent the light", async () => {
        const { start, control, answer } = setup();
        const [modes, other] = [start("modes"), start("other")];
        await modes.set("party", 1);
        other.listen();
        answer("other", "one_hour");
        other.press(1);
        assert.ok(control.status().stack[0].until, "an hour stays an hour");
    });

    it("is not overwritten by a program from before, also in a view that says when it is done", async () => {
        const { start, stack, asked, color } = setup({ ...APPS, board: view({ ...LIGHT, cpu: START }) });
        const [board, cpu] = [start("board"), start("cpu")];
        board.use("cpu");
        board.listen();
        assert.equal(await cpu.set("blue"), "ok");
        await board.set("warm", 1);
        assert.equal(await cpu.set("red"), REFUSED);
        assert.deepEqual([color(), stack(), asked()], ["warm", ["board"], []]);
    });

    it("is not undone by a light that was still being restored", async () => {
        let save = () => {};
        const saving = new Promise<string>((resolve) => (save = () => resolve("white")));
        const { start, color } = setup(APPS, { device: { save: () => saving } });
        const cpu = start("cpu");
        cpu.listen();
        await settled();
        cpu.stop();
        const change = start("modes").set("warm", 1);
        save();
        assert.equal(await change, "ok");
        await settled();
        assert.equal(color(), "warm");
    });

    it("is also to allow a call that wyco asks about", async () => {
        const { gate, start, has, asked } = setup({
            ...APPS,
            modes: view({ "lighting.color": { confirm: "per_invocation" } }),
        });
        await start("cpu").set("blue");
        const { sessionId } = start("modes");
        const call = { sessionId, capabilityId: "lighting.color", input: { to: "warm" } };
        const { status, request_id: confirmationId } = await gate.calls.invokeAsUnit(call);
        assert.equal(status, "awaiting_approval");
        assert.deepEqual([has(), asked()], ["cpu", []], "one question is enough");
        await gate.decideRequest(confirmationId!, "confirmation", "approve");
        assert.equal((await gate.calls.invokeAsUnit({ ...call, confirmationId })).status, "ok");
        assert.equal(has(), "modes");
    });
});

describe("Dropping apps from the stack", () => {
    /** Three apps that all use the light. */
    async function three() {
        const parts = setup();
        const [cpu, modes, other] = [parts.start("cpu"), parts.start("modes"), parts.start("other")];
        await cpu.set("blue");
        await modes.set("party", 1);
        await other.set("violet", 1);
        assert.deepEqual(parts.stack(), ["other", "modes", "cpu"]);
        return { ...parts, cpu, modes, other };
    }

    it("lets the chosen one go on as it was, and all above it stay out", async () => {
        const { cpu, modes, other, stack, asked, color, goBackTo } = await three();
        assert.equal(goBackTo("cpu"), true);
        await settled();
        assert.deepEqual([stack(), color()], [["cpu"], "blue"]);
        assert.equal(await cpu.set("red"), "ok");
        assert.deepEqual([await modes.set("party", 1), await other.set("violet")], [REFUSED, REFUSED]);
        assert.deepEqual([stack(), asked()], [["cpu"], []]);

        // Not even once nobody has it
        cpu.stop();
        assert.deepEqual([await modes.set("party", 1), stack()], [REFUSED, []]);
    });

    it("drops only those above the chosen one", async () => {
        const { modes, stack, color, goBackTo } = await three();
        goBackTo("modes");
        await settled();
        assert.deepEqual([stack(), color()], [["modes", "cpu"], "party"]);
        modes.stop();
        await settled();
        assert.deepEqual([stack(), color()], [["cpu"], "blue"]);
    });

    it("drops all, and the light is as before the first one", async () => {
        const { cpu, modes, stack, color, control } = await three();
        assert.equal(control.clear(), true);
        await settled();
        assert.deepEqual([stack(), color()], [[], "white"]);
        assert.deepEqual([await cpu.set("red"), await modes.set("party", 1)], [REFUSED, REFUSED]);
        assert.equal(control.clear(), false);
    });

    it("also takes back what the user pressed first", async () => {
        const { start, stack, color, control } = setup();
        const modes = start("modes");
        await modes.set("dim", 1);
        await modes.set("party", 2);
        control.clear();
        await settled();
        assert.deepEqual([stack(), color()], [[], "white"]);
    });

    it("also drops the apps that the user is asked about", async () => {
        const { start, control, asked, stack } = setup();
        const [cpu, build] = [start("cpu"), start("build")];
        await cpu.set("blue");
        await build.set("yellow");
        control.clear();
        assert.deepEqual([await build.set("yellow"), asked(), stack()], [REFUSED, [], []]);
    });

    it("counts more than what the user pressed before that", async () => {
        const { cpu, modes, stack, control, goBackTo } = await three();
        const pause = () => new Promise((resolve) => setTimeout(resolve, 300));
        await pause();
        goBackTo("cpu");
        assert.equal(await modes.set("party", 5, 150), REFUSED, "the view sends it only now");
        await pause();
        control.clear();
        assert.equal(await modes.set("party", 6, 150), REFUSED);
        assert.equal(await cpu.set("red"), REFUSED);
        assert.deepEqual(stack(), []);
    });

    it("lasts until the user presses something there, or the app starts again", async () => {
        const { cpu, modes, start, stack, control } = await three();
        control.clear();
        assert.equal(await modes.set("warm", 2), "ok");
        assert.equal(await modes.set("dim"), "ok");
        assert.equal(await cpu.set("red"), REFUSED);
        modes.stop();
        cpu.stop();
        assert.equal(await start("cpu").set("red"), "ok");
        assert.deepEqual(stack(), ["cpu"]);
    });

    it("lasts until an app with takeControl() needs the light for something new", async () => {
        const { start, stack, control } = setup();
        const build = start("build");
        const leave = build.listen();
        await settled();
        control.clear();
        await settled();
        assert.deepEqual([build.heard, stack()], [[false, true, false], []]);
        leave();
        build.listen();
        await settled();
        assert.deepEqual([build.heard.at(-1), stack()], [true, ["build"]]);
    });

    it("also drops the programs that worked for an app, but not one with a place of its own", async () => {
        const { start, stack, asked, goBackTo } = setup({ ...APPS, board: view({ ...LIGHT, cpu: START, clock: START }) });
        const [build, cpu, clock, board] = [start("build"), start("cpu"), start("clock"), start("board")];
        await build.set("yellow");
        await cpu.set("blue");
        board.use("cpu", 1);
        board.use("clock", 1);
        await board.set("dim", 1);
        assert.deepEqual([await cpu.set("blue"), await clock.set("green")], ["ok", "ok"]);
        goBackTo("build");
        assert.deepEqual([await cpu.set("blue"), await clock.set("green")], [REFUSED, REFUSED]);
        assert.deepEqual([stack(), asked()], [["build"], []]);

        const again = setup({ ...APPS, board: view({ ...LIGHT, cpu: START }) });
        const [program, modes, user] = [again.start("cpu"), again.start("modes"), again.start("board")];
        await program.set("blue");
        await modes.set("party", 1);
        user.use("cpu", 1);
        await program.set("red");
        assert.deepEqual(again.stack(), ["board", "modes", "cpu"]);
        again.goBackTo("cpu");
        assert.equal(await program.set("green"), "ok");
        assert.deepEqual(again.stack(), ["cpu"]);
    });

    it("drops an app for good, also if another window of it had a place below", async () => {
        const { start, stack, goBackTo } = setup();
        const [cpu, first, modes, second] = [start("cpu"), start("other"), start("modes"), start("other")];
        await cpu.set("blue");
        await first.set("red", 1);
        await modes.set("party", 2);
        await second.set("violet", 3);
        first.stop();
        assert.equal(await second.set("violet"), "ok");
        goBackTo("modes");
        assert.deepEqual(stack(), ["modes", "cpu"]);
        assert.equal(await second.set("violet"), REFUSED);
        assert.deepEqual(stack(), ["modes", "cpu"]);
    });

    it("says which apps are without the light because of that", async () => {
        const { cpu, modes, other, control, goBackTo } = await three();
        const refused = () => control.status().refused;
        assert.deepEqual(refused(), []);
        goBackTo("modes");
        assert.deepEqual(refused(), ["other"]);
        await other.set("violet", 9);
        assert.deepEqual(refused(), [], "the user has pressed something there");
        control.clear();
        assert.deepEqual(refused().sort(), ["cpu", "modes", "other"]);
        cpu.stop();
        modes.stop();
        assert.deepEqual(refused(), ["other"]);
    });

    it("doesn't say so of a program that works for the app in control again", async () => {
        const { start, control } = setup({ ...APPS, board: view({ ...LIGHT, cpu: START }) });
        const [board, cpu] = [start("board"), start("cpu")];
        await cpu.set("blue");
        control.clear();
        assert.deepEqual(control.status().refused, ["cpu"]);
        const leave = board.use("cpu", 1);
        assert.equal(await cpu.set("red"), "ok");
        assert.deepEqual(control.status().refused, []);
        leave();
        assert.deepEqual(control.status().refused, ["cpu"]);
    });

    it("has nothing to go back to once that app has ended or the user has locked the light", async () => {
        const { cpu, control, stack } = await three();
        const [top, , last] = control.status().stack;
        assert.equal(control.returnTo(top.id), false, "it has the light");
        control.lock(null);
        assert.deepEqual([stack(), control.returnTo(last.id), control.clear()], [[], false, false]);
        control.unlock();
        assert.deepEqual(stack(), ["other", "modes", "cpu"]);
        cpu.stop();
        assert.equal(control.returnTo(last.id), false);
        assert.deepEqual(stack(), ["other", "modes"]);
    });
});

describe("A light that the user locked", () => {
    it("is for no app and asks nothing, until the user releases it", async () => {
        const { start, control, color, log, has, asked, stack } = setup();
        const [cpu, build, modes] = [start("cpu"), start("build"), start("modes")];
        cpu.listen();
        await cpu.set("blue");
        await build.set("yellow");
        control.lock(null);
        await settled();
        assert.deepEqual([color(), cpu.heard.at(-1), has(), asked()], ["blue", false, null, []]);
        assert.deepEqual([await cpu.set("red"), await build.set("red")], [REFUSED, REFUSED]);
        assert.deepEqual([stack(), asked()], [[], []]);

        control.unlock();
        await settled();
        assert.deepEqual([has(), cpu.heard.at(-1)], ["cpu", true]);
        assert.equal(await modes.set("dim"), REFUSED);
        cpu.stop();
        await settled();
        assert.equal(color(), "blue");
        assert.deepEqual(log, ["save white", "save blue", "restore blue"]);
    });

    it("can still be set by the user, but not by what the view does itself", async (t) => {
        t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
        const { start, control, color, has } = setup({ ...APPS, board: view({ ...LIGHT, cpu: START }) });
        const [board, cpu] = [start("board"), start("cpu")];
        await board.set("dim", 1);
        board.use("cpu");
        control.lock(null);
        assert.equal(await cpu.set("red"), REFUSED);
        t.mock.timers.tick(60_000);
        assert.equal(await board.set("party"), REFUSED);
        assert.equal(await board.set("white", 2), "ok");
        assert.equal(await board.set("warm", 2), "ok", "one press can take several commands");
        t.mock.timers.tick(6000);
        assert.equal(await board.set("party"), REFUSED);
        assert.deepEqual([color(), control.locked], ["warm", { until: null }]);

        control.unlock();
        assert.equal(has(), "board", "the view that set it goes on");
        board.stop();
        await settled();
        assert.equal(color(), "warm");
    });

    it("stays as the user sets it meanwhile, also once that app ends", async () => {
        const { start, control, color } = setup();
        const [cpu, modes] = [start("cpu"), start("modes")];
        await cpu.set("blue");
        control.lock(null);
        await modes.set("warm", 1);
        modes.stop();
        await settled();
        assert.equal(color(), "warm");
    });

    it("says which apps are locked out", async () => {
        const { start, control } = setup();
        const [cpu, build, modes] = [start("cpu"), start("build"), start("modes")];
        start("clock");
        await cpu.set("blue");
        control.lock(null);
        assert.deepEqual(control.status().refused, ["cpu"]);
        let changes = 0;
        const following = control.changes$.subscribe(() => changes++);
        await build.set("yellow");
        await build.set("yellow");
        following.unsubscribe();
        assert.equal(changes, 1, "the page hears of it once");
        await modes.set("warm", 1);
        assert.deepEqual(control.status().refused.sort(), ["build", "cpu", "modes"], "and not the one that never tried");
        build.stop();
        assert.deepEqual(control.status().refused.sort(), ["cpu", "modes"]);

        await Promise.all([start("other").set("red"), start("other").set("red")]);
        assert.deepEqual(control.status().refused.sort(), ["cpu", "modes", "other"], "once for both windows");
        control.unlock();
        assert.deepEqual(control.status().refused, []);
        control.lock(null);
        assert.deepEqual(control.status().refused.sort(), ["cpu", "modes"], "each lock starts anew");
    });

    it("can't be changed by what the user pressed before", async () => {
        const { start, control, color } = setup();
        const [modes, other] = [start("modes"), start("other")];
        await modes.set("warm", 1, 1000);
        control.lock(null);
        assert.equal(await modes.set("party", 1), REFUSED);
        assert.equal(await other.set("party", 1, 500), REFUSED);
        assert.equal(color(), "warm");
        assert.equal(await other.set("white", 2), "ok");
    });

    it("stays as it is if the app that had it ends meanwhile", async () => {
        const { start, control, color } = setup();
        const cpu = start("cpu");
        await cpu.set("blue");
        control.lock(null);
        cpu.stop();
        control.unlock();
        await settled();
        assert.equal(color(), "blue");
    });

    it("is not given to an app that may always interrupt another one", async () => {
        const { start, control, answer } = setup();
        const [cpu, build] = [start("cpu"), start("build")];
        await cpu.set("blue");
        await build.set("yellow");
        answer("build", "always");
        build.stop();
        control.lock(null);
        assert.equal(await start("build").set("yellow"), REFUSED);
    });

    it("ends by itself, also if the computer slept", (t) => {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        let now = 1_000_000;
        t.mock.method(Date, "now", () => now);
        const { control } = setup();
        control.lock(now + 60 * 60_000);
        now += 59 * 60_000;
        t.mock.timers.tick(59 * 60_000);
        assert.deepEqual(control.locked, { until: 1_000_000 + 60 * 60_000 });
        now += 60 * 60_000;
        t.mock.timers.tick(30_000);
        assert.equal(control.locked, null);
    });
});

it("What the user decided about the light still holds after a restart", async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-devices-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "devices.json");
    const restart = () => setup(APPS, { choices: new DeviceChoices(file) });

    const first = restart();
    await first.start("cpu").set("blue");
    await first.start("build").set("yellow");
    first.answer("build", "always");
    first.control.lock(null);

    const second = restart();
    assert.equal(await second.start("cpu").set("blue"), REFUSED);
    second.control.unlock();
    assert.equal(await second.start("cpu").set("blue"), "ok");
    assert.equal(await second.start("build").set("yellow"), "ok");
    assert.equal(restart().control.locked, null);

    restart().control.lock(Date.now() - 1);
    assert.equal(restart().control.locked, null);
    fs.writeFileSync(file, "{ damaged");
    t.mock.method(console, "error", () => {});
    assert.deepEqual(restart().control.status().priorities, []);
});

describe("Agents and the light", () => {
    const call = (gate: WycoGate, capabilityId: string, input: unknown = { to: "green" }) =>
        gate.calls.invokeAsAgent({ capabilityId, channel: "agent", input, purpose: "Test" });

    it("go on top once the user allows a call, and the user can go back", async () => {
        const { gate, start, log, stack, color, goBackTo } = setup();
        const cpu = start("cpu");
        await cpu.set("blue");
        const allow = async () => {
            const { status, request_id } = await call(gate, "lighting.color");
            assert.equal(status, "awaiting_approval");
            await gate.decideRequest(request_id!, "confirmation", "approve");
            await settled();
        };
        await allow();
        assert.equal(await cpu.set("red"), REFUSED);
        assert.deepEqual([stack(), color()], [["an agent", "cpu"], "green"]);
        await allow();
        assert.deepEqual(stack(), ["an agent", "cpu"]);

        goBackTo("cpu");
        await settled();
        assert.deepEqual([stack(), color()], [["cpu"], "blue"]);
        assert.equal(await cpu.set("red"), "ok");

        // What it changed stays once no app is left that could change it
        await allow();
        cpu.stop();
        await settled();
        assert.deepEqual([stack(), color()], [[], "green"]);
        const before = log.length;
        await allow();
        assert.deepEqual([stack(), log.length], [[], before], "nobody waits, so nothing has to be kept from them");
        await start("modes").set("warm", 1);
        const saved = log.length;
        await allow();
        await allow();
        assert.equal(log.length, saved + 1, "one place is enough for all that agents change");
    });

    it("set it with a unit that ends at once, and that stays on top as well", async () => {
        const units = { ...APPS, mode: program(LIGHT, RUN), other: program(LIGHT, RUN) };
        const { gate, start, log, stack, color, goBackTo } = setup(units);
        const cpu = start("cpu");
        await cpu.set("blue");
        /** An agent calls a unit that sets the light and answers. */
        const set = async (unitId: string, to: string) => {
            const run = start(unitId);
            assert.equal(await run.set(to), "ok");
            run.stop();
            await settled();
        };
        await set("mode", "green");
        assert.deepEqual([stack(), color()], [["mode", "cpu"], "green"]);
        assert.equal(await cpu.set("red"), REFUSED);

        // Whatever agents change after that takes its place
        const saved = log.length;
        await set("mode", "pink");
        assert.deepEqual([stack(), color()], [["mode", "cpu"], "pink"]);
        await set("other", "grey");
        assert.deepEqual([stack(), color()], [["other", "cpu"], "grey"]);
        const { request_id } = await call(gate, "lighting.color");
        await gate.decideRequest(request_id!, "confirmation", "approve");
        assert.deepEqual([stack(), color()], [["an agent", "cpu"], "green"]);
        await set("mode", "pink");
        assert.deepEqual([stack(), log.length], [["mode", "cpu"], saved]);

        goBackTo("cpu");
        await settled();
        assert.deepEqual([stack(), color()], [["cpu"], "blue"]);
        await set("mode", "green");
        cpu.stop();
        await settled();
        assert.deepEqual([stack(), color()], [[], "green"]);
    });

    it("keep one place below a view that the user pressed something in", async () => {
        const { start, stack, color } = setup({ ...APPS, mode: program(LIGHT, RUN) });
        const [cpu, modes] = [start("cpu"), start("modes")];
        await cpu.set("blue");
        const set = async (to: string) => {
            const run = start("mode");
            await run.set(to);
            run.stop();
            await settled();
        };
        await set("green");
        await modes.set("party", 1);
        assert.deepEqual(stack(), ["modes", "mode", "cpu"]);
        // A run that nobody allowed doesn't get the place that an agent's call has left
        assert.equal(await start("clock").set("tick"), REFUSED);
        await set("pink");
        assert.deepEqual([stack(), color()], [["mode", "modes", "cpu"], "pink"]);
        modes.stop();
        await settled();
        assert.deepEqual([stack(), color()], [["mode", "cpu"], "pink"]);
    });

    it("leave nothing to the same unit when a view uses it", async () => {
        const units = { ...APPS, mode: program(LIGHT, RUN), board: view({ ...LIGHT, mode: {} }) };
        const { gate, start, stack, color, asked } = setup(units);
        const answersAgent = ({ sessionId }: { sessionId: string }) => gate.calls.callerOf(sessionId)!.answersAgent;
        const cpu = start("cpu");
        await cpu.set("blue");
        const run = start("mode");
        assert.deepEqual([answersAgent(run), answersAgent(cpu)], [true, false]);
        await run.set("green");
        run.stop();
        await settled();

        const board = start("board");
        board.use("mode");
        const used = start("mode", board.sessionId);
        assert.equal(answersAgent(used), false);
        assert.equal(await used.set("pink"), REFUSED);
        assert.deepEqual([stack(), color(), asked()], [["mode", "cpu"], "green", ["board"]]);
    });

    it("start a program that goes on top at once, whether the user was asked or not", async () => {
        for (const agentStart of ["allowed", "unasked"] as const) {
            const { start, stack, asked, color } = setup();
            const cpu = start("cpu");
            await cpu.set("blue");
            const build = start("build", undefined, agentStart);
            assert.equal(await build.set("yellow"), "ok");
            assert.deepEqual([stack(), asked()], [["build", "cpu"], []]);
            assert.equal(await cpu.set("red"), REFUSED);
            build.stop();
            await settled();
            assert.deepEqual([stack(), color()], [["cpu"], "blue"], "unlike a single call, it was running");

            // Also if no app is left
            cpu.stop();
            await settled();
            const last = start("build", undefined, agentStart);
            await last.set("yellow");
            last.stop();
            await settled();
            assert.deepEqual([stack(), color()], [[], "white"]);
        }
    });

    it("start one that follows takeControl(), which hears that it is its turn", async () => {
        const { start, stack } = setup();
        await start("cpu").set("blue");
        const build = start("build", undefined, "unasked");
        build.listen();
        await settled();
        assert.deepEqual([stack(), build.heard], [["build", "cpu"], [false, true]]);
    });

    it("get past a lock only if the user has just allowed the start", async () => {
        const { start, stack, color, control } = setup();
        await start("cpu").set("blue");
        control.lock(null);
        const unasked = start("build", undefined, "unasked");
        assert.equal(await unasked.set("yellow"), REFUSED);
        assert.deepEqual([color(), control.status().refused], ["blue", ["cpu", "build"]]);
        assert.equal(await start("clock", undefined, "allowed").set("tick"), "ok");
        assert.equal(color(), "tick");

        // The user has allowed each call that changes something
        const calls = setup({ ...APPS, mode: program(LIGHT, RUN) });
        calls.control.lock(null);
        assert.equal(await calls.start("mode").set("green"), "ok");

        const later = setup();
        later.control.lock(null);
        const build = later.start("build", undefined, "unasked");
        await build.set("yellow");
        later.control.unlock();
        assert.equal(await build.set("yellow"), "ok");
        assert.deepEqual([later.stack(), stack()], [["build"], []]);
    });

    it("can tell which units wait for the light", async () => {
        const { start, control, answer } = setup();
        const waiting = () => Object.keys(APPS).filter((unitId) => control.isWaitedForBy(unitId));
        const cpu = start("cpu");
        await cpu.set("blue");
        assert.deepEqual(waiting(), []);
        const build = start("build");
        await build.set("yellow");
        assert.deepEqual(waiting(), ["build"], "the user is asked about it");
        answer("build", "until_done");
        assert.deepEqual(waiting(), ["cpu"]);
        control.clear();
        assert.deepEqual(waiting(), ["cpu", "build"], "the user dropped both");
        const again = start("cpu");
        await again.set("blue");
        assert.deepEqual(waiting(), ["build"], "an earlier run of the one in control doesn't count");
        control.lock(null);
        assert.deepEqual(waiting(), ["cpu", "build"]);
    });

    it("count more than what the user pressed before that", async () => {
        const { gate, start, stack } = setup();
        const [cpu, modes] = [start("cpu"), start("modes")];
        await cpu.set("blue");
        await new Promise((resolve) => setTimeout(resolve, 300));
        const { request_id } = await call(gate, "lighting.color");
        await gate.decideRequest(request_id!, "confirmation", "approve");
        assert.equal(await modes.set("party", 1, 150), REFUSED);
        assert.deepEqual(stack(), ["an agent", "cpu"]);
    });

    it("don't change it otherwise while an app has it or the user has locked it", async () => {
        const { gate, start, control, color } = setup();
        gate.registry.get("lighting.color")!.agentAccess = { allow_tiers: ["full"] };
        assert.equal((await call(gate, "lighting.color")).status, "ok");
        assert.equal(color(), "green");
        control.lock(null);
        assert.equal((await call(gate, "lighting.color")).code, REFUSED, "also if no app has it");
        control.unlock();

        await start("cpu").set("blue");
        const taken = await call(gate, "lighting.color");
        assert.equal(taken.code, REFUSED);
        assert.match(taken.message!, /an app is using the light/);
        control.lock(null);
        assert.match((await call(gate, "lighting.color")).message!, /the user has locked the light/);
        assert.equal(color(), "blue");
    });

    it("don't see inControl() and takeControl() as capabilities", async () => {
        const { gate } = setup();
        for (const controlId of [inControlId("lighting"), takeControlId("lighting")]) {
            assert.equal((await call(gate, controlId, {})).code, "CAPABILITY_NOT_FOUND");
            assert.ok(!gate.registry.catalogue().some(({ id }) => id === controlId));
            const plan = () => gate.planUnits({ units: { lamp: program({ ...LIGHT, [controlId]: {} }) } });
            assert.throws(plan, new RegExp(`Leave "${controlId}" out of uses`));
        }
    });

    it("start a unit that may change it, because the user just allowed that", async () => {
        const { start } = setup({ ...APPS, flash: program(LIGHT, RUN) });
        await start("cpu").set("blue");
        assert.equal(await start("flash").set("red"), "ok");
    });

    it("read how it is shared, which is no part of what the user approves", () => {
        const { gate } = setup();
        const environment = environmentOf(program(LIGHT), gate.registry);
        const declarations = generateDeclarations(environment);
        assert.match(declarations, /The color\. Fails with NOT_IN_CONTROL while another app is using the light/);
        for (const name of ["inControl", "takeControl"]) {
            assert.ok(declarations.includes(`export function ${name}(): Observable<boolean>;`), name);
        }
        assert.doesNotMatch(JSON.stringify(environmentToSave(environment)), /device|control/);

        const reading = environmentOf(program({ "lighting.state": {} }), gate.registry);
        assert.doesNotMatch(generateDeclarations(reading), /control/);
    });
});

describe("The shell", () => {
    async function open(t: TestContext) {
        const parts = setup();
        const auth = new DaemonAuth();
        const app = createDaemonApp(parts.gate, undefined, { auth });
        const send = (route: string, body?: object, token = auth.shellToken) =>
            app.request(route, {
                headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
                ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
            });
        const devices = async () => ((await (await send("/devices")).json()) as { devices: any[] }).devices;
        t.after(() => parts.control.unlock());
        return { ...parts, send, devices, auth };
    }

    it("shows who has the light, and lets the user decide who gets it", async (t) => {
        const { gate, start, send, devices } = await open(t);
        const cpu = start("cpu");
        await cpu.set("blue");
        const [{ stack: places, ...light }] = await devices();
        assert.deepEqual(places.map(({ id: _, ...place }: { id: string }) => place), [{ unit_id: "cpu", until: null }]);
        const rest = { source: "lighting", name: "the light", asking: [], refused: [], locked: null, problem: null, priorities: [] };
        assert.deepEqual(light, rest);
        await start("build").set("yellow");
        const [{ asking: [question] }] = await devices();
        assert.equal(question.unit_id, "build");

        const shown = async () => (await devices())[0].stack.map((place: { unit_id: string }) => place.unit_id);
        const post = async (action: string, body: object = {}) => (await send(`/devices/lighting/${action}`, body)).status;
        assert.equal(await post("answer", { id: question.id, handover: "forever" }), 400);
        assert.equal(await post("answer", { id: "other", handover: "always" }), 409);
        assert.equal(await post("answer", { id: question.id, handover: "always" }), 200);
        const pair = { unit_id: "build", over: "cpu" };
        assert.deepEqual([await shown(), (await devices())[0].priorities], [["build", "cpu"], [pair]]);
        assert.equal(await post("drop-priority", pair), 200);
        assert.deepEqual((await devices())[0].priorities, []);

        const [top, next] = (await devices())[0].stack;
        assert.equal(await post("return"), 400);
        assert.equal(await post("return", { id: top.id }), 409);
        assert.equal(await post("return", { id: next.id }), 200);
        assert.deepEqual(await shown(), ["cpu"]);
        assert.equal(await post("clear"), 200);
        assert.deepEqual(await shown(), []);
        assert.equal(await post("clear"), 409);

        const decisions = gate.audit.list().filter(({ actor }) => actor === "user").slice(-4);
        assert.deepEqual(
            decisions.map(({ action, details }) => [action, details]),
            [
                ["hand_over_device:lighting", { ...pair, handover: "always" }],
                ["drop_device_priority:lighting", pair],
                ["return_device:lighting", { unit_id: "cpu", dropped: ["build"] }],
                ["clear_device:lighting", { dropped: ["cpu"] }],
            ],
        );
    });

    it("lets only the user lock the light", async (t) => {
        const { gate, start, send, devices, auth } = await open(t);
        await start("cpu").set("blue");
        const lock = "/devices/lighting/lock";
        for (const action of ["lock", "unlock", "answer", "return", "clear", "drop-priority"]) {
            assert.equal((await send(`/devices/lighting/${action}`, {}, auth.agentToken)).status, 403);
        }
        assert.equal((await send("/devices", undefined, auth.agentToken)).status, 403);
        assert.equal((await send(lock, { minutes: 0 })).status, 400);
        assert.equal((await send("/devices/tv/lock", { minutes: null })).status, 404);
        assert.equal((await send(lock, { minutes: null })).status, 200);
        assert.deepEqual([(await devices())[0].locked, (await devices())[0].stack], [{ until: null }, []]);
        assert.equal((await send("/devices/lighting/unlock", {})).status, 200);
        assert.deepEqual([(await devices())[0].locked, (await devices())[0].stack[0].unit_id], [null, "cpu"]);

        const decisions = gate.audit.list().filter(({ actor }) => actor === "user").map(({ action }) => action);
        assert.deepEqual(decisions.slice(-2), ["lock_device:lighting", "unlock_device:lighting"]);
    });

    it("says which press a call follows", async (t) => {
        const { start, send } = await open(t);
        await start("cpu").set("blue");
        const { sessionId } = start("modes");
        const body = { session_id: sessionId, capability_id: "lighting.color", input: { to: "warm" } };
        const code = async (sent: object) => ((await (await send("/invoke/unit", sent)).json()) as { code?: string }).code;
        assert.equal(await code(body), REFUSED);
        assert.equal(await code({ ...body, press: { number: 1, ms_ago: 0 } }), undefined);
    });

    it("lets go of the light once the page is gone, however that happens", async (t) => {
        const { gate, send, has, asked, start } = await open(t);
        const { key } = gate.getUnit("modes")!.slot.current!;
        const page = await openPage(send);
        const openView = async () => {
            const res = await send("/units/modes/sessions", { view_key: key, page_id: page.id });
            const { session_id } = (await res.json()) as { session_id: string };
            await send("/invoke/unit/stream", { session_id, capability_id: "lighting.control", stream_id: session_id });
        };
        await openView();
        assert.equal(has(), "modes");

        // It connects again before wyco notices that the connection is gone
        const again = await openPage(send);
        assert.equal(has(), null);
        assert.equal(await page.isCut(), true);
        await openView();
        assert.deepEqual([has(), asked()], ["modes", []], "it is not its own rival");

        await again.close();
        assert.equal(has(), null);
        assert.equal(await start("cpu").set("blue"), "ok");
    });
});
