import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AskReason, CapabilityDescriptor } from "@wyco/core";
import { NEVER, defer } from "rxjs";
import { DaemonAuth, WycoGate, createDaemonApp, type Session, type UnitRunner } from "../../dist/exports.js";
import { TEXT, install, program, runner, submit, view, type Uses } from "../helpers.ts";

const OFFERS = {
    "bank.read": { labels: ["sensitive"] },
    "news.read": { labels: ["untrusted"] },
    "clock.read": {},
    "home.light": { effect: "mutating" },
    "home.wipe": { effect: "destructive" },
    "web.search": { labels: ["external"] },
} satisfies Record<string, Partial<CapabilityDescriptor>>;

/** A unit that takes a text, and so has a run of its own for each caller. */
const taking = (uses: Uses) => program(uses, { input: TEXT });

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

    // Stands in for programs: a run is its session, and the test makes its calls
    let latest: Session;
    const run: UnitRunner["run"] = (unitId, _input, caller) =>
        defer(() => {
            latest = gate.calls.openSession(unitId, undefined, caller);
            return NEVER;
        });
    gate.runUnitsWith(runner(run));
    /** The run that a session starts by using a unit. */
    const use = ({ id: sessionId }: Session, unitId: string): Session => {
        const call = gate.calls.callAsUnit({ sessionId, capabilityId: unitId, input: {} });
        assert.equal(call.status, "ok", "using a unit asks nothing by itself");
        assert.ok(call.status === "ok");
        call.signal$.subscribe();
        return latest;
    };
    /** What a call has to wait for, or "none" if it runs. */
    const asks = async ({ id: sessionId }: Session, capabilityId: string): Promise<string> => {
        const result = await gate.calls.invokeAsUnit({ sessionId, capabilityId, input: {} });
        return result.status === "ok" ? "none" : (result.required_confirmation ?? result.code ?? result.status);
    };
    const open = (unitId: string) => gate.calls.openSession(unitId);
    return { gate, use, asks, open };
}

describe("A call in a run asks for what the caller of the run holds", () => {
    it("so the same unit asks for one caller, and not for another", async () => {
        const { gate, use, asks, open } = setup();
        install(gate, {
            search: taking({ "web.search": {}, "home.light": {} }),
            money: view({ search: {}, "bank.read": {} }),
            reader: view({ search: {}, "news.read": {} }),
            plain: view({ search: {}, "clock.read": {} }),
        });
        const table: Record<string, string[]> = {};
        for (const id of ["money", "reader", "plain"]) {
            const run = use(open(id), "search");
            table[id] = [await asks(run, "web.search"), await asks(run, "home.light")];
        }
        assert.deepEqual(table, {
            money: ["per_invocation", "none"],
            reader: ["none", "per_invocation"],
            plain: ["none", "none"],
        });
    });

    it("also if there are other units in between, and if the caller only gets it from a unit", async () => {
        const { gate, use, asks, open } = setup();
        install(gate, {
            bank: program({ "bank.read": {} }),
            search: taking({ "web.search": {} }),
            middle: taking({ search: {} }),
            board: view({ bank: {}, middle: {} }),
        });
        const run = use(use(open("board"), "middle"), "search");
        assert.equal(await asks(run, "web.search"), "per_invocation");
    });

    it("but not for one that all share, since nobody gives it anything", async () => {
        const { gate, use, asks, open } = setup();
        const once = program({ "web.search": {} }, { output: { shape: "request", schema: TEXT } });
        install(gate, {
            shared: program({ "web.search": {} }),
            once,
            board: view({ shared: {}, once: {}, "bank.read": {} }),
        });
        const calls = gate.callsInUse(gate.getUnit("board")!.active!);
        assert.deepEqual(calls.map(({ through, use: { id }, reasons }) => [through, id, reasons]), [
            ["bank.read", "bank.read", []],
            ["once", "once", []],
            // When it is called says something as well
            ["once", "web.search", ["sensitive"]],
            ["shared", "shared", []],
        ]);
        assert.equal(await asks(use(open("board"), "once"), "web.search"), "per_invocation");
        assert.equal(await asks(open("shared"), "web.search"), "none");
    });
});

describe("The question of a run", () => {
    function installed() {
        const all = setup();
        install(all.gate, { search: taking({ "web.search": {} }), board: view({ search: {}, "bank.read": {} }) });
        return all;
    }

    it("goes to the view that it is for, and ends with that", async () => {
        const { gate, use, asks, open } = installed();
        const board = open("board");
        const run = use(board, "search");
        assert.equal(await asks(run, "web.search"), "per_invocation");
        const [question] = gate.approvals.list();
        assert.deepEqual([question!.actor_id, question!.view_id, question!.target], ["search", "board", "web.search"]);

        gate.calls.endSession(board.id);
        assert.equal(await asks(run, "web.search"), "SESSION_ENDED");
    });

    it("has nobody to go to if a program started the run", async () => {
        const { gate, use, asks, open } = installed();
        install(gate, { watch: program({ search: {}, "bank.read": {} }) });
        assert.equal(await asks(use(open("watch"), "search"), "web.search"), "per_invocation");
        assert.deepEqual(gate.approvals.list(), []);
        const { action, outcome, details } = gate.audit.list().at(-1)!;
        assert.deepEqual(
            [action, outcome, details],
            ["invoke:web.search", "denied", { reason: "nobody_to_ask", caller: "watch" }],
        );
    });
});

describe("What the user is asked about in runs is up to the unit that they come from", () => {
    const UNITS = {
        search: taking({ "web.search": {}, "home.wipe": {} }),
        board: view({ search: {}, "bank.read": {} }),
        other: view({ search: {}, "bank.read": {} }),
    };
    const unaskedOf = (gate: WycoGate, unitId: string) => gate.unaskedOf(gate.getUnit(unitId)!);

    it("so a choice for one view counts there, and nowhere else", async () => {
        const { gate, use, asks, open } = setup();
        install(gate, UNITS);
        gate.setUnasked("board", ["sensitive"]);
        gate.setUnasked("search", ["sensitive", "destructive"]);
        assert.deepEqual([unaskedOf(gate, "board"), unaskedOf(gate, "search")], [["sensitive"], []]);

        const table: Record<string, string[]> = {};
        for (const id of ["board", "other"]) {
            const run = use(open(id), "search");
            table[id] = [await asks(run, "web.search"), await asks(run, "home.wipe")];
        }
        assert.deepEqual(table, {
            board: ["none", "typed_confirm"],
            other: ["per_invocation", "typed_confirm"],
        });
    });

    it("until an update of the other unit changes what that is about", () => {
        const { gate } = setup();
        const chosen: AskReason[] = ["sensitive", "destructive"];
        install(gate, UNITS);
        gate.setUnasked("board", chosen);
        submit(gate, { search: { ...UNITS.search, purpose: "Search better" } });
        assert.deepEqual(unaskedOf(gate, "board"), chosen);

        // Private data could go somewhere else now
        const wider = taking({ "web.search": { max_calls_per_minute: 5 }, "home.wipe": {}, "home.light": {} });
        install(gate, { search: wider });
        assert.deepEqual(unaskedOf(gate, "board"), ["destructive"]);
    });

    it("and new code for the other unit waits while something is switched off", () => {
        const { gate } = setup();
        install(gate, UNITS);
        assert.equal(submit(gate, { search: UNITS.search }, "// two").search!.status, "active");
        gate.setUnasked("board", ["sensitive"]);
        assert.equal(submit(gate, { search: UNITS.search }, "// three").search!.status, "awaiting_approval");
    });

    it("and the shell shows it there, before the user allows anything", async () => {
        const { gate } = setup();
        const lamp = taking({ "home.light": { confirm: "per_invocation" } });
        submit(gate, { ...UNITS, lamp, wall: view({ lamp: {} }) });
        const auth = new DaemonAuth();
        const res = await createDaemonApp(gate, undefined, { auth }).request("/units", {
            headers: { Authorization: `Bearer ${auth.shellToken}` },
        });
        const { units } = (await res.json()) as { units: Array<{ id: string; access: Array<Record<string, unknown>> }> };
        const shownIn = (unitId: string, used: string) => {
            const { access } = units.find(({ id }) => id === unitId)!;
            const { labels, effect, reasons, asks } = access.find(({ id }) => id === used)!;
            return [labels, effect, reasons, asks];
        };
        assert.deepEqual(shownIn("board", "search"), [
            ["external"],
            "destructive",
            ["destructive", "sensitive"],
            "typed_confirm",
        ]);
        assert.deepEqual(shownIn("wall", "lamp"), [[], "mutating", ["confirm"], "per_invocation"]);
    });
});

describe("Input that an agent gives a view", () => {
    it("waits for the user if a unit that the view passes it on to could send it", () => {
        const { gate } = setup();
        const input = { ...TEXT };
        install(gate, {
            search: taking({ "web.search": {} }),
            shared: program({ "web.search": {} }),
            board: view({ search: {} }, { input }),
            other: view({ shared: {} }, { input }),
        });
        const by = { actor: "agent", actor_id: "agent" } as const;
        const give = (unitId: string) => gate.updateInput({ unitId, input: { text: "x" }, by }).status;
        assert.deepEqual([give("board"), give("other")], ["awaiting_approval", "ok"]);
    });
});

describe("Updates that wait", () => {
    it("can be shown even if they make a circle", () => {
        const { gate } = setup();
        install(gate, { one: taking({ two: {} }), two: taking({}) } as never);
        submit(gate, { one: taking({ "clock.read": {} }) }, "// new");
        submit(gate, { two: taking({ one: {} }) }, "// new");
        assert.ok(gate.approvalDigest(gate.getUnit("two")!));
    });
});
