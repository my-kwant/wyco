import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { startId } from "@wyco/core/shell";
import { Subject } from "rxjs";
import {
    DiskUnitStore,
    ProgramRunner,
    RevisionStore,
    WorkerSupervisor,
    WycoGate,
    type SlotProvider,
} from "../../dist/exports.js";
import { connectLight, install, program, submit, view } from "../helpers.ts";

const READ = "notes.list";

interface Version {
    code?: string;
    reads?: boolean;
    purpose?: string;
}

function setup(t: TestContext) {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-slots-"));
    t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

    const gate = new WycoGate({ store: new DiskUnitStore(stateDir) });
    gate.registry.register(
        {
            id: READ,
            server_id: "notes",
            description: "List notes",
            shape: "request",
            labels: ["sensitive"],
            effect: "none",
            input_schema: { type: "object", properties: {} },
            output_schema: { type: "array", items: { type: "string" } },
            tiers: { full: { reduce: "full" } },
            tier_order: ["full"],
            attested: true,
        },
        async () => [],
    );

    const versionsOf = (kind: typeof view, id: string) => ({ code = "one", reads = false, purpose }: Version = {}) => {
        const manifest = kind(reads ? { [READ]: {} } : {}, purpose === undefined ? {} : { purpose });
        return [{ [id]: manifest }, code] as const;
    };
    const board = versionsOf(view, "board");
    const watch = versionsOf(program, "watch");
    return {
        stateDir,
        gate,
        submitBoard: (version?: Version) => submit(gate, ...board(version)).board!,
        installBoard: (version?: Version): SlotProvider => {
            install(gate, ...board(version));
            return gate.getUnit("board")!.slot;
        },
        installWatch: (version?: Version) => install(gate, ...watch(version)),
    };
}

describe("Slots (M7)", () => {
    it("emit a saved update as waiting, and as active only once it is allowed", (t) => {
        const { gate, submitBoard, installBoard } = setup(t);
        const slot = installBoard();
        const first = slot.active!.id;

        const active: Array<string | undefined> = [];
        const waiting: Array<string | undefined> = [];
        slot.active$.subscribe((revision) => active.push(revision?.id));
        slot.waiting$.subscribe((update) => waiting.push(update?.revision.id));
        assert.deepEqual([active, waiting], [[first], [undefined]]);

        const second = submitBoard({ reads: true }).revision.id;
        assert.deepEqual([active, waiting], [[first], [undefined, second]]);

        gate.approveUnit("board");
        assert.deepEqual([active, waiting], [[first, second], [undefined, second, undefined]]);

        const third = submitBoard({ code: "two", reads: true }).revision.id;
        assert.deepEqual(active, [first, second, third]);
    });

    it("emit nothing as active when an update is declined or cannot be activated", (t) => {
        const { stateDir, gate, submitBoard, installBoard } = setup(t);
        const slot = installBoard();
        const active: unknown[] = [];
        slot.active$.subscribe((revision) => active.push(revision?.id));

        submitBoard({ reads: true });
        gate.declineUpdate("board");
        assert.equal(slot.waiting, null);

        const damaged = submitBoard({ reads: true }).revision.id;
        fs.writeFileSync(path.join(stateDir, "units/board/revisions", damaged, "code.json"), "{}");
        assert.throws(() => gate.approveUnit("board"));
        assert.equal(active.length, 1);
    });

    it("have a change saved before anyone hears of it, and never show half of one", (t) => {
        const { stateDir, gate, submitBoard, installBoard } = setup(t);
        const slot = installBoard();
        const seen: unknown[] = [];
        slot.active$.subscribe((revision) => {
            const saved = new RevisionStore(stateDir).installation("board")!;
            seen.push([saved.active_revision === revision?.id, slot.waiting]);
        });

        submitBoard({ reads: true });
        gate.approveUnit("board");
        assert.deepEqual(seen, [[true, null], [true, null]]);
    });

    it("say that there is something else to run only for new code or new access", (t) => {
        const { gate, submitBoard, installBoard, installWatch } = setup(t);
        const slot = installBoard();
        let changes = -1;
        slot.current$.subscribe(() => changes++);

        submitBoard({ purpose: "The same, said differently" });
        installWatch();
        assert.equal(changes, 0);
        assert.equal(slot.current!.revisionId, slot.active!.id);

        submitBoard({ code: "two" });
        assert.equal(changes, 1);
        submitBoard({ code: "two", reads: true });
        assert.equal(changes, 1);
        gate.approveUnit("board");
        assert.equal(changes, 2);
    });

    it("are announced for the units there are, then for each new one", (t) => {
        const { stateDir, gate, installBoard } = setup(t);
        installBoard();

        const restarted = new WycoGate({ store: new DiskUnitStore(stateDir) });
        restarted.registry.register(gate.registry.get(READ)!.descriptor, async () => []);
        restarted.hydrateFromStore();
        const seen: string[] = [];
        restarted.slots$.subscribe((slot) => seen.push(slot.unitId));
        restarted.planUnits({ units: { other: view() } });
        restarted.planUnits({ units: { other: view({}, { purpose: "Something else" }) } });

        assert.deepEqual(seen, ["board", "other"]);
        assert.ok(restarted.getUnit("board")!.slot.active);
    });
});

/** Records what a program runner asks for. A program takes a moment to stop, like a real one. */
class FakeSupervisor {
    readonly log: string[] = [];
    readonly ended$ = new Subject<string>();
    /** What the program sends to those who follow it. */
    readonly sent$ = new Subject<unknown>();
    private readonly running = new Set<string>();

    isRunning(unitId: string): boolean {
        return this.running.has(unitId);
    }

    start(unitId: string, bundle: string): void {
        assert.ok(!this.running.has(unitId), "started while the old one was still running");
        this.running.add(unitId);
        this.log.push(`start ${bundle}`);
    }

    async stop(unitId: string): Promise<void> {
        await new Promise((resolve) => setTimeout(resolve, 5));
        if (this.running.delete(unitId)) {
            this.log.push("stop");
        }
    }

    output$() {
        return this.sent$;
    }

    /** The program ends by itself. */
    end(unitId: string): void {
        this.running.delete(unitId);
        this.log.push("end");
        this.ended$.next(unitId);
    }
}

function runner(gate: WycoGate, lingerMs = 0) {
    const supervisor = new FakeSupervisor();
    const programs = new ProgramRunner(gate, supervisor as unknown as WorkerSupervisor, lingerMs);
    /** Until everything asked for so far is done. */
    const settled = () => new Promise((resolve) => setTimeout(resolve, 40));
    return { supervisor, log: supervisor.log, programs, settled };
}

describe("Programs follow their slot (M7)", () => {
    it("restart for new code, and not otherwise", async (t) => {
        const { gate, installWatch } = setup(t);
        const { log, programs, settled } = runner(gate);
        installWatch();
        await programs.switchOn("watch");

        installWatch({ purpose: "The same, said differently" });
        await settled();
        installWatch({ code: "two" });
        await settled();
        assert.equal(programs.isSwitchedOn("watch"), true);
        await programs.switchOff("watch");
        assert.deepEqual(log, ["start one", "stop", "start two", "stop"]);
    });

    it("restart once for several quick updates, on the latest", async (t) => {
        const { gate, installWatch } = setup(t);
        const { log, programs } = runner(gate);
        installWatch();
        await programs.switchOn("watch");

        for (const code of ["two", "three", "four"]) {
            installWatch({ code });
        }
        await programs.switchOff("watch");
        assert.deepEqual(log, ["start one", "stop", "start four", "stop"]);
    });

    it("never start by an update, also if the user switches them off meanwhile", async (t) => {
        const { gate, installWatch } = setup(t);
        const { log, supervisor, programs, settled } = runner(gate);
        installWatch();
        installWatch({ code: "two" });
        await settled();
        assert.deepEqual(log, []);

        await programs.switchOn("watch");
        installWatch({ code: "three" });
        await programs.switchOff("watch");
        await settled();
        assert.equal(supervisor.isRunning("watch"), false);
        assert.equal(log.at(-1), "stop");
    });

    it("are not lost track of when the old one is slow to stop", async (t) => {
        const { stateDir, gate, installWatch } = setup(t);
        installWatch();
        const stubborn = path.join(stateDir, "stubborn");
        fs.writeFileSync(stubborn, '#!/bin/sh\ntrap "" TERM\nexec sleep 5\n', { mode: 0o755 });

        const supervisor = new WorkerSupervisor(gate, stubborn);
        t.after(() => supervisor.shutdown());
        supervisor.start("watch", "");
        await new Promise((resolve) => setTimeout(resolve, 100));
        await supervisor.stop("watch");
        supervisor.start("watch", "");

        // Long enough for the old one to be gone
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.equal(supervisor.isRunning("watch"), true);
        assert.equal(gate.getUnit("watch")!.lifecycle, "running");
    });
});

describe("Programs run while somebody uses them", () => {
    /** An open view that follows the program, as the gate lets it. */
    function follow(gate: WycoGate, sessionId = gate.calls.openSession("board").id) {
        const res = gate.calls.callAsUnit({ sessionId, capabilityId: "watch", input: {} });
        assert.ok(res.status === "ok");
        const values: unknown[] = [];
        const following = res.signal$.subscribe(({ value }) => values.push(value));
        return { values, sessionId, leave: () => following.unsubscribe() };
    }

    function using(t: TestContext, lingerMs?: number) {
        const { gate, installWatch, stateDir } = setup(t);
        const run = runner(gate, lingerMs);
        installWatch();
        install(gate, { board: view({ watch: {} }) });
        return { gate, installWatch, stateDir, ...run };
    }

    it("starts one for all who follow it, and stops it after the last", async (t) => {
        const { gate, supervisor, log, programs, settled } = using(t);
        const [one, two] = [follow(gate), follow(gate)];
        await settled();
        assert.deepEqual(log, ["start one"]);
        assert.equal(programs.isSwitchedOn("watch"), false);
        supervisor.sent$.next({ text: "hello" });
        assert.deepEqual([one.values, two.values], [[{ text: "hello" }], [{ text: "hello" }]]);

        one.leave();
        await settled();
        assert.deepEqual(log, ["start one"]);
        // As when the user closes the view
        gate.calls.endSession(two.sessionId);
        await settled();
        assert.deepEqual(log, ["start one", "stop"]);
    });

    it("lets it go on for a moment, for a view that is loaded again", async (t) => {
        const { gate, log, settled } = using(t, 60);
        const first = follow(gate);
        await settled();
        first.leave();
        const again = follow(gate);
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.deepEqual(log, ["start one"]);
        again.leave();
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.deepEqual(log, ["start one", "stop"]);
    });

    it("stops one that changes something as soon as its view lets go of it, and not when the view is gone", async (t) => {
        const { gate, log, settled } = using(t, 60_000);
        connectLight(gate);
        install(gate, { mode: program({ "lighting.color": {} }), panel: view({ mode: { start: true } }) }, "one");
        const switchOn = () => {
            const { id: sessionId } = gate.calls.openSession("panel");
            const res = gate.calls.callAsUnit({ sessionId, capabilityId: startId("mode"), input: {} });
            assert.ok(res.status === "ok");
            return { sessionId, run: res.signal$.subscribe() };
        };

        const { run } = switchOn();
        await settled();
        run.unsubscribe();
        await settled();
        assert.deepEqual(log.splice(0), ["start one", "stop"]);

        const { sessionId } = switchOn();
        await settled();
        gate.calls.endSession(sessionId);
        await settled();
        assert.deepEqual(log, ["start one"]);
    });

    it("goes on without them if the user switched it on, and for them if they switched it off", async (t) => {
        const { gate, log, programs, settled } = using(t);
        const first = follow(gate);
        await programs.switchOn("watch");
        first.leave();
        await settled();
        assert.equal(programs.isSwitchedOn("watch"), true);

        const second = follow(gate);
        await programs.switchOff("watch");
        assert.deepEqual([log, programs.isSwitchedOn("watch")], [["start one"], false]);
        second.leave();
        await settled();
        assert.deepEqual(log, ["start one", "stop"]);
    });

    it("moves them to the new version", async (t) => {
        const { gate, installWatch, supervisor, log, settled } = using(t);
        const { values } = follow(gate);
        await settled();
        installWatch({ code: "two" });
        await settled();
        assert.deepEqual(log, ["start one", "stop", "start two"]);
        supervisor.sent$.next({ text: "from two" });
        assert.deepEqual(values, [{ text: "from two" }]);
    });

    it("also runs those that were saved before wyco was started", async (t) => {
        const { stateDir } = using(t);
        const restarted = new WycoGate({ store: new DiskUnitStore(stateDir) });
        restarted.hydrateFromStore();
        const { log, settled } = runner(restarted);
        follow(restarted);
        await settled();
        assert.deepEqual(log, ["start one"]);
    });

    it("does not start one again that ended by itself", async (t) => {
        const { gate, installWatch, supervisor, log, programs, settled } = using(t);
        await programs.switchOn("watch");
        supervisor.end("watch");
        assert.equal(programs.isSwitchedOn("watch"), false);
        installWatch({ code: "two" });
        await settled();
        assert.deepEqual(log, ["start one", "end"]);

        // Until somebody follows it
        follow(gate);
        await settled();
        assert.equal(log.at(-1), "start two");
    });
});
