import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { AskReason, CapabilityDescriptor } from "@wyco/core";
import { DaemonAuth, DiskUnitStore, WycoGate, createDaemonApp } from "../../dist/exports.js";
import { TEXT, install, program, submit, view, type Uses } from "../helpers.ts";

const OFFERS = {
    "bank.read": { labels: ["sensitive"] },
    "news.read": { labels: ["untrusted"] },
    "clock.read": {},
    "home.light": { effect: "mutating" },
    "web.search": { labels: ["external"] },
    "cloud.wipe": { labels: ["external"], effect: "destructive" },
} satisfies Record<string, Partial<CapabilityDescriptor>>;

function newGate(stateDir?: string): WycoGate {
    const gate = new WycoGate(stateDir ? { store: new DiskUnitStore(stateDir) } : {});
    for (const [id, over] of Object.entries(OFFERS)) {
        const descriptor: CapabilityDescriptor = {
            id,
            server_id: id.split(".")[0],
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
    return gate;
}

/** What a call has to wait for, or "none" if it runs. */
async function asks(gate: WycoGate, unitId: string, capabilityId: string): Promise<string> {
    const sessionId = gate.calls.openSession(unitId).id;
    const result = await gate.calls.invokeAsUnit({ sessionId, capabilityId, input: {} });
    return result.status === "ok" ? "none" : (result.required_confirmation ?? result.status);
}

const unaskedOf = (gate: WycoGate, unitId: string) => gate.unaskedOf(gate.getUnit(unitId)!);
const ALL: AskReason[] = ["sensitive", "untrusted", "destructive", "confirm"];

describe("questions that the user switched off for a unit", () => {
    it("are each about one reason, so a call with several asks until all are off", async () => {
        const gate = newGate();
        install(gate, { board: view({ "bank.read": {}, "news.read": {}, "cloud.wipe": {} }) });

        const modes: Record<string, string> = {};
        for (const off of [
            [],
            ["destructive"],
            ["destructive", "untrusted"],
            ["sensitive", "untrusted"],
            ["destructive", "untrusted", "sensitive"],
        ] satisfies AskReason[][]) {
            gate.setUnasked("board", off);
            modes[off.join()] = await asks(gate, "board", "cloud.wipe");
        }
        assert.deepEqual(modes, {
            "": "typed_confirm",
            destructive: "per_invocation",
            "destructive,untrusted": "per_invocation",
            "sensitive,untrusted": "typed_confirm",
            "destructive,untrusted,sensitive": "none",
        });
    });

    it("cover what the author of the unit asked for only by themselves", async () => {
        const gate = newGate();
        install(gate, { lamp: view({ "home.light": { confirm: "typed_confirm" }, "news.read": {} }) });
        gate.setUnasked("lamp", ["untrusted"]);
        assert.equal(await asks(gate, "lamp", "home.light"), "typed_confirm");
        gate.setUnasked("lamp", ["untrusted", "confirm"]);
        assert.equal(await asks(gate, "lamp", "home.light"), "none");
    });

    it("let a program do what it otherwise can't, and the history says so", async () => {
        const gate = newGate();
        install(gate, { watch: program({ "home.light": {}, "news.read": {} }) });
        assert.equal(await asks(gate, "watch", "home.light"), "per_invocation");

        gate.setUnasked("watch", ["untrusted"]);
        assert.equal(await asks(gate, "watch", "home.light"), "none");
        const { action, outcome, details } = gate.audit.list().at(-1)!;
        assert.deepEqual(
            [action, outcome, details],
            ["invoke:home.light", "granted", { tier: "full", unasked: ["untrusted"] }],
        );
    });

    it("say nothing about another unit, also one that it uses or that uses it", async () => {
        const gate = newGate();
        const uses: Uses = { "home.light": {}, "news.read": {} };
        install(gate, { watch: program(uses), board: view({ watch: {}, "home.light": {} }) });
        gate.setUnasked("board", ["untrusted"]);
        assert.equal(await asks(gate, "board", "home.light"), "none");
        assert.equal(await asks(gate, "watch", "home.light"), "per_invocation");

        gate.setUnasked("board", []);
        gate.setUnasked("watch", ["untrusted"]);
        assert.equal(await asks(gate, "board", "home.light"), "per_invocation");
    });

    it("leave an open view as it is", () => {
        const gate = newGate();
        install(gate, { board: view({ "bank.read": {}, "web.search": {} }) });
        const { slot } = gate.getUnit("board")!;
        const before = slot.current!.key;
        gate.setUnasked("board", ["sensitive"]);
        assert.equal(slot.current!.key, before);
    });
});

describe("calls of a program that wyco has to ask about", () => {
    const USES: Uses = { "home.light": {}, "news.read": {} };
    const blocked = (gate: WycoGate, unitId: string) => gate.blockedCallsOf(gate.getUnit(unitId)!);

    it("are listed once they were blocked, until the user lets it make them", async () => {
        const gate = newGate();
        install(gate, { watch: program(USES) });
        let added = 0;
        gate.calls.blocked.added$.subscribe(() => added++);
        assert.deepEqual(blocked(gate, "watch"), []);

        await asks(gate, "watch", "news.read");
        assert.deepEqual(blocked(gate, "watch"), []);
        await asks(gate, "watch", "home.light");
        await asks(gate, "watch", "home.light");
        assert.deepEqual([blocked(gate, "watch"), added], [["home.light"], 1]);

        gate.setUnasked("watch", ["untrusted"]);
        assert.deepEqual(blocked(gate, "watch"), []);
    });

    it("are no longer listed after an update", async () => {
        const gate = newGate();
        install(gate, { watch: program(USES) });
        await asks(gate, "watch", "home.light");
        install(gate, { watch: program(USES) }, "// another way");
        assert.deepEqual(blocked(gate, "watch"), []);
    });

    it("don't include those of a view, which can ask", async () => {
        const gate = newGate();
        install(gate, { board: view(USES) });
        assert.equal(await asks(gate, "board", "home.light"), "per_invocation");
        assert.deepEqual(blocked(gate, "board"), []);
    });

    it("are listed with the program that they were made for, because the user decides there", async () => {
        const gate = newGate();
        const lamp = program({ "home.light": {} }, { input: TEXT });
        install(gate, { lamp, watch: program({ lamp: {}, "news.read": {} }) });
        const caller = gate.calls.callerOf(gate.calls.openSession("watch").id)!;
        const { id: sessionId } = gate.calls.openSession("lamp", undefined, caller);
        const result = await gate.calls.invokeAsUnit({ sessionId, capabilityId: "home.light", input: {} });
        assert.equal(result.status, "awaiting_approval");
        assert.deepEqual([blocked(gate, "watch"), blocked(gate, "lamp")], [["home.light"], []]);
    });

    it("are shown to the user, and not to agents", async () => {
        const gate = newGate();
        install(gate, { watch: program(USES) });
        await asks(gate, "watch", "home.light");
        const auth = new DaemonAuth();
        const app = createDaemonApp(gate, undefined, { auth });
        const read = async (token: string, route: string) =>
            (await app.request(`http://localhost${route}`, { headers: { Authorization: `Bearer ${token}` } })).text();
        assert.deepEqual(JSON.parse(await read(auth.shellToken, "/units")).units[0].blocked, ["home.light"]);
        for (const route of ["/units", "/units/watch"]) {
            assert.doesNotMatch(await read(auth.agentToken, route), /blocked/);
        }
    });
});

describe("an update of a unit with questions switched off", () => {
    const START: Uses = { "bank.read": {}, "home.light": {}, "news.read": {}, "web.search": {} };

    /** What is still off after the user allowed the unit to use something else. */
    function after(uses: Uses, chosen?: Record<string, AskReason[]>): AskReason[] {
        const gate = newGate();
        install(gate, { board: view(START) });
        gate.setUnasked("board", ["sensitive", "untrusted"]);
        const { status } = submit(gate, { board: view(uses) }).board!;
        assert.equal(status, "awaiting_approval");
        assert.deepEqual(unaskedOf(gate, "board"), ["sensitive", "untrusted"], "Nothing is allowed yet");
        gate.approveUnit("board", undefined, chosen);
        return unaskedOf(gate, "board");
    }

    it("asks again only where the access changed", () => {
        assert.deepEqual(after({ ...START, "clock.read": {} }), ["sensitive", "untrusted"]);
        // One more thing that is sent, and with it one more that can be deleted because of outside text
        assert.deepEqual(after({ ...START, "cloud.wipe": {} }), []);
        assert.deepEqual(after({ ...START, "web.search": { max_calls_per_minute: 5 }, "clock.read": {} }), ["untrusted"]);
    });

    it("goes by what the user chose with it", () => {
        const uses = { ...START, "cloud.wipe": {} };
        assert.deepEqual(after(uses, { board: ["sensitive"] }), ["sensitive"]);
        assert.deepEqual(after({ ...START, "clock.read": {} }, { board: [] }), []);
        assert.deepEqual(after(uses, { other: ALL }), []);
    });

    /** Whether new code for `changed` is in use at once, if nobody is asked about these in "board". */
    function newCode(changed: string, unasked: AskReason[]): string {
        const gate = newGate();
        const units = {
            watch: program({ "bank.read": {}, "news.read": {} }),
            board: view({ watch: {}, "home.light": {}, "cloud.wipe": {} }),
            other: view({ "home.light": {} }),
        };
        install(gate, units);
        gate.setUnasked("board", unasked);
        const { status, reasons } = submit(gate, { [changed]: units[changed as keyof typeof units] }, "// new")[changed]!;
        assert.equal(reasons.length > 0, status === "awaiting_approval");
        return status;
    }

    it("waits if new code could send private data or destroy something unasked", () => {
        assert.equal(newCode("board", []), "active");
        // Already so for a unit that reads nothing from outside
        assert.equal(newCode("board", ["untrusted"]), "active");
        assert.equal(newCode("board", ["sensitive"]), "awaiting_approval");
        assert.equal(newCode("board", ["destructive"]), "awaiting_approval");
    });

    it("waits as well if the code is that of a program whose values it gets", () => {
        assert.equal(newCode("watch", ["sensitive"]), "awaiting_approval");
        assert.equal(newCode("watch", ["untrusted"]), "active");
        assert.equal(newCode("other", ["sensitive"]), "active");
    });

    const USES: Uses = { "bank.read": {}, "web.search": {} };
    const SHARED = program(USES);
    // Runs once for each call, by what the user chose for the unit that calls it
    const PER_CALL = program(USES, { input: TEXT });

    for (const [how, detour] of Object.entries<(gate: WycoGate) => void>({
        "takes an input for a while": (gate) => {
            submit(gate, { watch: PER_CALL });
        },
        "gets its new code while it takes an input": (gate) => {
            submit(gate, { watch: PER_CALL });
            submit(gate, { watch: PER_CALL }, "// new");
        },
        "takes an input that the user allowed with something else": (gate) => {
            install(gate, { watch: program({ ...USES, "clock.read": {} }, { input: TEXT }) });
        },
        "takes an input, and the user is said to have chosen for it": (gate) => {
            submit(gate, { watch: program({ ...USES, "clock.read": {} }, { input: TEXT }) });
            gate.approveUnit("watch", undefined, { watch: ["sensitive"] });
        },
        "has questions switched off while it takes an input": (gate) => {
            submit(gate, { watch: PER_CALL });
            gate.setUnasked("watch", ["sensitive"]);
        },
    })) {
        it(`doesn't bring the choice back with other code if it ${how}`, async () => {
            const gate = newGate();
            install(gate, { watch: SHARED });
            gate.setUnasked("watch", ["sensitive"]);
            assert.equal(await asks(gate, "watch", "web.search"), "none");

            detour(gate);
            submit(gate, { watch: SHARED }, "// new");
            const { active } = gate.getUnit("watch")!;
            assert.deepEqual([active!.code.source, active!.manifest.input], ["// new", undefined]);
            assert.equal(await asks(gate, "watch", "web.search"), "per_invocation");
        });
    }
});

describe("the choice of the user", () => {
    function inFolder(run: (stateDir: string) => void | Promise<void>) {
        return async () => {
            const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-unasked-"));
            try {
                await run(stateDir);
            } finally {
                fs.rmSync(stateDir, { recursive: true, force: true });
            }
        };
    }
    const PROGRAM = program({ "bank.read": {} });
    const BOARD = view({ watch: {}, "web.search": {} });

    it(
        "outlives a restart, and so does why an update waits",
        inFolder((stateDir) => {
            const before = newGate(stateDir);
            install(before, { watch: PROGRAM, board: BOARD });
            before.setUnasked("board", ["sensitive"]);
            const { reasons } = submit(before, { watch: PROGRAM }, "// new").watch!;
            assert.match(reasons.join(), /private data is sent out/);

            const restarted = newGate(stateDir);
            restarted.hydrateFromStore();
            assert.deepEqual(unaskedOf(restarted, "board"), ["sensitive"]);
            assert.deepEqual(restarted.getUnit("watch")!.waiting!.reasons, reasons);
        }),
    );

    it(
        "is not read back for a unit that it can't count for",
        inFolder((stateDir) => {
            const uses: Uses = { "bank.read": {}, "web.search": {} };
            install(newGate(stateDir), { watch: program(uses, { input: TEXT }) });
            const store = new DiskUnitStore(stateDir);
            const [saved] = store.loadAll();
            store.saveUnit({ ...saved!, unasked: ["sensitive"] });

            const restarted = newGate(stateDir);
            restarted.hydrateFromStore();
            assert.deepEqual(restarted.getUnit("watch")!.unasked, []);
        }),
    );

    it(
        "goes with the unit when that is removed",
        inFolder((stateDir) => {
            const gate = newGate(stateDir);
            const units = { board: view({ "bank.read": {}, "web.search": {} }) };
            install(gate, units);
            gate.setUnasked("board", ["sensitive"]);
            gate.removeUnit("board");
            install(gate, units);
            assert.deepEqual(unaskedOf(gate, "board"), []);
        }),
    );

    it(
        "is not for agents to make, or to read",
        inFolder(async (stateDir) => {
            const gate = newGate(stateDir);
            install(gate, { board: view({ "bank.read": {}, "web.search": {} }) });
            const auth = new DaemonAuth();
            const app = createDaemonApp(gate, undefined, { auth });
            const send = (token: string, route: string, body?: object) =>
                app.request(`http://localhost${route}`, {
                    method: body ? "POST" : "GET",
                    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Host: "localhost" },
                    ...(body ? { body: JSON.stringify(body) } : {}),
                });
            const body = { unasked: ["sensitive"], installation_id: gate.installationId("board") };

            const refused = await send(auth.agentToken, "/units/board/questions", body);
            assert.equal(refused.status, 403);
            assert.deepEqual(unaskedOf(gate, "board"), []);

            const another = { ...body, installation_id: "inst_earlier" };
            assert.equal((await send(auth.shellToken, "/units/board/questions", another)).status, 409);
            const unknown = { ...body, unasked: ["everything"] };
            assert.equal((await send(auth.shellToken, "/units/board/questions", unknown)).status, 400);

            assert.equal((await send(auth.shellToken, "/units/board/questions", body)).status, 200);
            const { units } = (await (await send(auth.shellToken, "/units")).json()) as {
                units: Array<{ approved_unasked: string[]; approved_access: Array<{ id: string; asks: string }> }>;
            };
            assert.deepEqual(units[0]!.approved_unasked, ["sensitive"]);
            assert.equal(units[0]!.approved_access.find(({ id }) => id === "web.search")!.asks, "none");

            for (const route of ["/units", "/units/board"]) {
                assert.doesNotMatch(await (await send(auth.agentToken, route)).text(), /unasked/);
            }
            // A manifest has no word for it either
            const plan = { units: { board: { ...view({ "bank.read": {} }), unasked: ["sensitive"] } } };
            assert.equal((await send(auth.agentToken, "/units/plan", plan)).status, 400);
        }),
    );
});
