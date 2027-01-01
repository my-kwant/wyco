import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import type { JsonSchema, UnitManifest } from "@wyco/core";
import { startId } from "@wyco/core/shell";
import { BehaviorSubject, type Observable } from "rxjs";
import { ProgramRunner, SubmissionQueue, WorkerSupervisor, WycoGate, type Handover } from "../../dist/exports.js";
import { connectLight, install, pressed, program, view } from "../helpers.ts";

const AGENT = { actor: "agent", actor_id: "claude" } as const;
const LIGHT = { "lighting.color": {} };

async function until(isDone: () => unknown, what: string): Promise<void> {
    for (const start = Date.now(); !isDone(); await new Promise((resolve) => setTimeout(resolve, 10))) {
        assert.ok(Date.now() - start < 10_000, `Timed out waiting for ${what}`);
    }
}

/** Shows how busy the computer is. It knows nothing of other apps, and tries again after an error. */
const CPU = (name = "cpu") => `
import { concatMap, retry, timer, combineLatest } from "rxjs";
import { load } from "@wyco/host";
import { color } from "@wyco/lighting";
export default () => combineLatest([load(), timer(0, 50)]).pipe(
    concatMap(async ([percent]) => {
        await color({ to: "${name} " + percent });
        return { text: percent + "%" };
    }),
    retry({ delay: 50 }),
);`;

/** Asks for the light only while a build runs. */
const BUILD = `
import { map, of, switchMap } from "rxjs";
import { runs } from "@wyco/ci";
import { color, takeControl } from "@wyco/lighting";
const show = () => takeControl().pipe(switchMap(async (mine) => {
    if (mine) await color({ to: "build" });
    return "running";
}));
export default () => runs().pipe(
    map((state) => { if (state === "crash") throw new Error("crash"); return state; }),
    switchMap((state) => (state === "running" ? show() : of(state))),
    map((text) => ({ text })),
);`;

/** Sets the light once, and goes on until it is switched off. */
const FOCUS = `
import { NEVER, concat, defer, retry } from "rxjs";
import { color } from "@wyco/lighting";
export default () => concat(defer(() => color({ to: "focus" })).pipe(retry({ delay: 50 })), NEVER);`;

/** Shows the load during a build, and otherwise only says whether another app does. */
const RELAY = `
import { map, switchMap } from "rxjs";
import { runs } from "@wyco/ci";
import { cpu } from "@wyco/units";
const others = () => cpu().pipe(map((value) => ({ text: value === null ? "nobody" : "somebody" })));
export default () => runs().pipe(switchMap((state) => (state === "running" ? cpu.start() : others())));`;

/** wyco with both programs, and a view that uses them and sets the light when the user presses something. */
async function setup(t: TestContext) {
    const gate = new WycoGate();
    const light = connectLight(gate);
    const load = new BehaviorSubject(10);
    const build = new BehaviorSubject("none");
    const offer = (id: string, output_schema: JsonSchema, values: Observable<unknown>) =>
        gate.registry.register(
            {
                id,
                server_id: id.split(".")[0]!,
                description: id,
                shape: "stream",
                labels: [],
                effect: "none",
                input_schema: { type: "object", properties: {} },
                output_schema,
                tiers: { full: { reduce: "full" } },
                tier_order: ["full"],
                attested: true,
            },
            () => values,
        );
    offer("host.load", { type: "number" }, load);
    offer("ci.runs", { type: "string" }, build);

    const supervisor = new WorkerSupervisor(gate);
    const runner = new ProgramRunner(gate, supervisor, 0);
    t.after(() => supervisor.shutdown());
    const queue = new SubmissionQueue(gate);
    const manifests: Record<string, UnitManifest> = {
        cpu: program({ ...LIGHT, "host.load": {} }),
        build: program({ ...LIGHT, "ci.runs": {} }),
        focus: program(LIGHT, { output: undefined }),
        relay: program({ cpu: { start: true }, "ci.runs": {} }),
    };
    const submit = async (sources: Record<string, string>) => {
        const units = Object.fromEntries(Object.keys(sources).map((id) => [id, manifests[id]!]));
        gate.planUnits({ units });
        const code = Object.fromEntries(Object.entries(sources).map(([id, source]) => [id, { source }]));
        const { response } = await queue.submit(AGENT, code);
        assert.ok(response.ok, JSON.stringify(response));
        for (const id of Object.keys(sources)) {
            if (gate.getUnit(id)!.waiting) {
                gate.approveUnit(id);
            }
        }
    };
    await submit({ cpu: CPU(), build: BUILD });
    install(gate, { room: view({ "lighting.color": {}, cpu: { start: true }, build: { start: true } }) });

    const { id: sessionId } = gate.calls.openSession("room");
    let presses = 0;
    /** Shows what a call sends in the view, or "off" for null. */
    const show = (capabilityId: string, number?: number) => {
        const shown: string[] = [];
        const res = gate.calls.callAsUnit({ sessionId, capabilityId, input: {}, press: pressed(number) });
        assert.ok(res.status === "ok", JSON.stringify(res));
        const following = res.signal$.subscribe({
            next: ({ value }) => shown.push((value as { text: string } | null)?.text ?? "off"),
            error: () => {},
        });
        return { shown, leave: () => following.unsubscribe() };
    };
    /** Runs a program for the view, and shows its values there. */
    const follow = (unitId: string, number?: number) => show(startId(unitId), number);
    /** Only shows them while it runs. */
    const read = (unitId: string) => show(unitId);
    const press = async (to: string) => {
        const params = { sessionId, capabilityId: "lighting.color", input: { to }, press: pressed(++presses) };
        assert.equal((await gate.calls.invokeAsUnit(params)).status, "ok");
    };
    const shows = (color: string) => until(() => light.color() === color, `"${color}"`);
    /** The apps that use the light, the one that has it first. */
    const stack = () => light.control.status().stack.map((place) => place.unit_id);
    /** The apps that wyco asks the user about. */
    const asked = () => light.control.status().asking.map((question) => question.unit_id);
    const answer = (unitId: string, handover: Handover) => {
        const question = light.control.status().asking.find((other) => other.unit_id === unitId)!;
        assert.ok(light.control.answer(question.id, handover));
    };
    return { ...light, gate, load, build, runner, supervisor, submit, follow, read, press, shows, stack, asked, answer, newPress: () => ++presses };
}

describe("Programs that share a light", { concurrency: 3 }, () => {
    it("asks about a build, and goes on with the load after it", { timeout: 60_000 }, async (t) => {
        const { load, build, runner, shows, submit, stack, asked, answer } = await setup(t);
        await runner.switchOn("cpu");
        await shows("cpu 10");
        await runner.switchOn("build");
        build.next("running");
        await until(() => asked().includes("build"), "the question");
        load.next(20);
        await shows("cpu 20");
        answer("build", "until_done");
        await shows("build");
        load.next(80);
        build.next("none");
        await shows("cpu 80");

        // The user allowed only the first build
        build.next("running");
        await until(() => asked().includes("build"), "the next question");
        answer("build", "always");
        await shows("build");
        // An update of the one that waits doesn't interrupt the build
        await submit({ cpu: CPU("new") });
        await until(() => stack().includes("cpu"), "the new version");
        await shows("build");
        build.next("none");
        await shows("new 80");
        build.next("running");
        await shows("build");
    });

    it("gives the light back when the program that has it fails", { timeout: 60_000 }, async (t) => {
        const { build, runner, shows, asked, answer } = await setup(t);
        await runner.switchOn("cpu");
        await shows("cpu 10");
        await runner.switchOn("build");
        build.next("running");
        await until(() => asked().includes("build"), "the question");
        answer("build", "until_done");
        await shows("build");
        build.next("crash");
        await shows("cpu 10");
    });

    it("lets a program work in the view that has the light, and only as long as that uses it", { timeout: 60_000 }, async (t) => {
        const { load, follow, press, newPress, shows, color, stack, asked } = await setup(t);
        await press("deep work");
        const cpu = follow("cpu");
        await shows("cpu 10");
        await until(() => cpu.shown.at(-1) === "10%", "the first value");
        assert.deepEqual(stack(), ["room"]);
        cpu.leave();
        await press("movie");
        load.next(50);
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.deepEqual([color(), stack(), asked()], ["movie", ["room"], []]);

        // And starts again with a press, however soon that is
        const again = follow("cpu", newPress());
        await shows("cpu 50");
        again.leave();
        await shows("movie");
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.deepEqual(asked(), []);
    });

    it("changes with each mode that an agent switches on, in any order", { timeout: 60_000 }, async (t) => {
        const { load, runner, submit, shows, stack, asked, control } = await setup(t);
        await submit({ focus: FOCUS });
        await runner.switchOn("cpu", "unasked");
        await shows("cpu 10");
        await runner.switchOn("focus", "unasked");
        await shows("focus");
        assert.deepEqual(stack(), ["focus", "cpu"]);

        // Both are on already
        await runner.switchOn("cpu", "unasked");
        await shows("cpu 10");
        await runner.switchOn("focus", "unasked");
        await shows("focus");
        assert.deepEqual([stack()[0], asked()], ["focus", []]);

        // Also if the user has taken the light from all of them
        control.clear();
        await shows("white");
        await runner.switchOn("focus", "unasked");
        await shows("focus");
        await runner.switchOff("focus");
        await shows("white");

        load.next(30);
        await runner.switchOn("cpu", "unasked");
        await shows("cpu 30");
        await runner.switchOff("cpu");
        await shows("white");
        assert.deepEqual(stack(), []);
    });

    it("doesn't start a program over that has what it needs", { timeout: 60_000 }, async (t) => {
        const { gate, runner, build, shows, asked } = await setup(t);
        const starts = (unitId: string) =>
            gate.audit.list().filter(({ action, actor_id: id }) => action === "start" && id === unitId).length;
        await runner.switchOn("cpu", "unasked");
        await shows("cpu 10");
        await runner.switchOn("cpu", "unasked");
        await runner.switchOn("build", "unasked");
        await runner.switchOn("build", "unasked");
        assert.deepEqual([starts("cpu"), starts("build")], [1, 1]);

        // The user's own switch leaves it to the question
        await runner.switchOff("build");
        await runner.switchOn("build");
        build.next("running");
        await until(() => asked().includes("build"), "the question");
        await runner.switchOn("build");
        assert.equal(starts("build"), 2);
        await shows("cpu 10");
    });

    it("stays as the user sets it during a build", { timeout: 60_000 }, async (t) => {
        const { build, runner, follow, press, shows, stack } = await setup(t);
        await runner.switchOn("build");
        const { shown } = follow("build");
        build.next("running");
        await shows("build");
        await press("movie");
        assert.deepEqual(stack(), ["room", "build"]);
        build.next("almost");
        await until(() => shown.at(-1) === "almost", "the view to go on");
        await shows("movie");
        assert.deepEqual(stack(), ["room"], "the program is done with it");
    });

    it("are read without being started or kept running", { timeout: 60_000 }, async (t) => {
        const { runner, supervisor, read, follow, newPress, shows, color, stack, asked } = await setup(t);
        const { shown, leave } = read("cpu");
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.deepEqual([shown, supervisor.isRunning("cpu"), color()], [["off"], false, "white"]);

        await runner.switchOn("cpu");
        await until(() => shown.at(-1) === "10%", "its values");
        // Whoever comes later gets them too
        assert.equal(read("cpu").shown.at(-1), "10%");
        await runner.switchOff("cpu");
        assert.deepEqual([shown.at(-1), supervisor.isRunning("cpu")], ["off", false]);
        await shows("white");

        const run = follow("cpu", newPress());
        await until(() => shown.at(-1) === "10%", "the values of the next run");
        assert.deepEqual([stack(), asked()], [["room"], []]);
        run.leave();
        await until(() => shown.at(-1) === "off", "its end");
        leave();
    });

    it("are off for those who read one that fails, and back with its next run", { timeout: 60_000 }, async (t) => {
        const { runner, build, read } = await setup(t);
        const { shown } = read("build");
        await runner.switchOn("build");
        await until(() => shown.at(-1) === "none", "its first value");
        build.next("crash");
        await until(() => shown.at(-1) === "off", "its end");
        build.next("calm");
        await runner.switchOn("build");
        await until(() => shown.at(-1) === "calm", "the next run");
    });

    it("can start others on purpose, and read them otherwise", { timeout: 60_000 }, async (t) => {
        const { build, runner, supervisor, submit, gate, shows, color } = await setup(t);
        await submit({ relay: RELAY });
        install(gate, { wall: view({ relay: {} }) });
        const { id: sessionId } = gate.calls.openSession("wall");
        const said: string[] = [];
        const res = gate.calls.callAsUnit({ sessionId, capabilityId: "relay", input: {} });
        assert.ok(res.status === "ok");
        res.signal$.subscribe(({ value }) => said.push((value as { text: string } | null)?.text ?? "off"));
        await runner.switchOn("relay");
        await until(() => said.at(-1) === "nobody", "the relay");
        assert.deepEqual([said, supervisor.isRunning("cpu"), color()], [["off", "nobody"], false, "white"]);

        build.next("running");
        await shows("cpu 10");
        await until(() => said.at(-1) === "10%", "the load");
        build.next("none");
        await until(() => said.at(-1) === "nobody", "the end of the load");
        await shows("white");
    });
});
