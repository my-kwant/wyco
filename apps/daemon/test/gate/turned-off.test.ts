import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { CapabilityDescriptor } from "@wyco/core";
import { inControlId, takeControlId } from "@wyco/core/shell";
import { NEVER, Subscription } from "rxjs";
import {
    DaemonAuth,
    DiskUnitStore,
    WycoGate,
    createDaemonApp,
    generateDeclarations,
} from "../../dist/exports.js";
import { connectLight, environmentOf, install, program, runner, submit, view, type Units, type Uses } from "../helpers.ts";

const OFFERS = {
    "bank.read": { labels: ["sensitive"] },
    "news.read": { labels: ["untrusted"] },
    "clock.read": {},
    "home.light": { shape: "action", asks_when: "tainted" },
    "web.search": { labels: ["external"] },
} satisfies Record<string, Partial<CapabilityDescriptor>>;

function newGate(stateDir?: string): WycoGate {
    const gate = new WycoGate(stateDir ? { store: new DiskUnitStore(stateDir) } : {});
    for (const [id, over] of Object.entries(OFFERS)) {
        offer(gate, id, over);
    }
    gate.hydrateFromStore();
    return gate;
}

function offer(gate: WycoGate, id: string, over: Partial<CapabilityDescriptor>): void {
    const descriptor: CapabilityDescriptor = {
        id,
        server_id: id.split(".")[0]!,
        description: id,
        shape: "request",
        labels: [],
        input_schema: { type: "object", properties: {} },
        output_schema: {},
        tiers: { full: { reduce: "full" } },
        tier_order: ["full"],
        attested: true,
        ...over,
    };
    gate.registry.register(descriptor, async () => "done");
}

const OPTIONAL = { optional: true };
/** Reads private data, and can also send something out if the user lets it. */
const BOARD: Uses = { "bank.read": {}, "web.search": OPTIONAL };

/** What becomes of a call: "ok", what it asks the user, or why it is refused. */
async function calls(gate: WycoGate, unitId: string, capabilityId: string): Promise<string> {
    const sessionId = gate.calls.openSession(unitId).id;
    const result = await gate.calls.invokeAsUnit({ sessionId, capabilityId, input: {} });
    return result.required_confirmation ?? result.code ?? result.status;
}

const usesOf = (gate: WycoGate, unitId: string) => Object.keys(gate.getUnit(unitId)!.active!.manifest.uses);

/** Submits units and lets the user allow them with these parts turned off. */
function allow(gate: WycoGate, units: Units, turnedOff: Record<string, string[]>): void {
    submit(gate, units);
    const [unitId] = Object.keys(units);
    gate.approveUnit(unitId!, gate.reviewOf(unitId!, turnedOff).digest, { turnedOff });
}

describe("A part that the user turns off when they allow a unit", () => {
    it("can't be called, and is left out of the questions of the others", async () => {
        const gate = newGate();
        install(gate, { whole: view(BOARD) });
        allow(gate, { board: view(BOARD) }, { board: ["web.search"] });

        assert.equal(await calls(gate, "whole", "web.search"), "per_invocation");
        assert.deepEqual(usesOf(gate, "board"), ["bank.read"]);
        assert.equal(await calls(gate, "board", "bank.read"), "ok");
        const refused = await calls(gate, "board", "web.search");
        assert.ok(!["ok", "per_invocation"].includes(refused), refused);
    });

    it("no longer makes the others ask", async () => {
        const gate = newGate();
        const uses: Uses = { "home.light": {}, "news.read": OPTIONAL };
        allow(gate, { lamp: view(uses) }, { lamp: [] });
        allow(gate, { dark: view(uses) }, { dark: ["news.read"] });
        assert.equal(await calls(gate, "lamp", "home.light"), "per_invocation");
        assert.equal(await calls(gate, "dark", "home.light"), "ok");
    });

    it("has to be one that the unit can do without", () => {
        const gate = newGate();
        submit(gate, { board: view(BOARD) });
        for (const id of ["bank.read", "news.read"]) {
            assert.throws(() => gate.reviewOf("board", { board: [id] }), new RegExp(`can do without.*${id}`));
            assert.throws(() => gate.approveUnit("board", undefined, { turnedOff: { board: [id] } }), /can do without/);
        }
        assert.equal(gate.getUnit("board")!.active, null);
    });

    it("is part of what the user was shown, so the digest is only for exactly that choice", () => {
        const gate = newGate();
        submit(gate, { board: view(BOARD) });
        const whole = gate.reviewOf("board").digest;
        const turnedOff = { board: ["web.search"] };
        const without = gate.reviewOf("board", turnedOff).digest;
        assert.notEqual(whole, without);
        assert.equal(gate.reviewOf("board").digest, whole, "looking changes nothing");

        assert.throws(() => gate.approveUnit("board", whole, { turnedOff }), /changed since/);
        assert.throws(() => gate.approveUnit("board", without), /changed since/);
        gate.approveUnit("board", without, { turnedOff });
        assert.deepEqual(usesOf(gate, "board"), ["bank.read"]);
    });

    it("is written down with the decision", () => {
        const gate = newGate();
        submit(gate, { board: view(BOARD) });
        const [record] = gate.approveUnit("board", undefined, { turnedOff: { board: ["web.search"] } });
        assert.deepEqual(record!.details, { uses: ["bank.read@full"], turned_off: ["web.search"] });
    });

    it("doesn't stop another unit that reads this one", async () => {
        const gate = newGate();
        gate.runUnitsWith(runner(() => NEVER));
        const feed = program({ "clock.read": {}, "bank.read": OPTIONAL });
        allow(gate, { feed }, { feed: ["bank.read"] });
        install(gate, { board: view({ feed: {}, "web.search": {} }) });
        // It may ask although nothing private is on now: turning that on again must not need the other's agent
        assert.equal(await calls(gate, "board", "web.search"), "per_invocation");

        gate.setTurnedOff("feed", []);
        assert.equal(await calls(gate, "board", "web.search"), "per_invocation");
        assert.deepEqual(gate.getUnit("board")!.waiting, null);
    });
});

describe("An update of a unit with a part turned off", () => {
    const setup = () => {
        const gate = newGate();
        allow(gate, { board: view(BOARD) }, { board: ["web.search"] });
        return gate;
    };

    it("keeps it off without a question while it can do without it", () => {
        const gate = setup();
        const { board } = submit(gate, { board: view(BOARD) }, "// other code");
        assert.equal(board!.status, "active");
        assert.equal(gate.getUnit("board")!.active!.code.source, "// other code");
        assert.deepEqual(usesOf(gate, "board"), ["bank.read"]);
    });

    it("asks if it needs that now", () => {
        const gate = setup();
        const { board } = submit(gate, { board: view({ ...BOARD, "web.search": {} }) });
        assert.equal(board!.status, "awaiting_approval");
        assert.match(board!.reasons.join(), /Added new capability/);
        assert.deepEqual(usesOf(gate, "board"), ["bank.read"]);
        gate.approveUnit("board");
        assert.deepEqual(usesOf(gate, "board"), ["bank.read", "web.search"]);
    });

    it("forgets that once the unit no longer uses it", () => {
        const gate = setup();
        submit(gate, { board: view({ "bank.read": {} }) });
        const { board } = submit(gate, { board: view(BOARD) });
        assert.equal(board!.status, "awaiting_approval");
        assert.deepEqual(Object.keys(gate.getUnit("board")!.waiting!.revision.manifest.uses), ["bank.read", "web.search"]);
    });

    it("that waits for other access still shows it as off", () => {
        const gate = setup();
        submit(gate, { board: view({ ...BOARD, "news.read": {} }) });
        assert.deepEqual(Object.keys(gate.getUnit("board")!.waiting!.revision.manifest.uses), ["bank.read", "news.read"]);
        gate.approveUnit("board");
        assert.deepEqual(usesOf(gate, "board"), ["bank.read", "news.read"]);
    });

    it("isn't more access just because something became optional, or no longer is", () => {
        const gate = newGate();
        install(gate, { board: view({ "bank.read": {}, "web.search": {} }) });
        assert.equal(submit(gate, { board: view(BOARD) }).board!.status, "active");
        assert.equal(submit(gate, { board: view({ "bank.read": {}, "web.search": {} }) }).board!.status, "active");
    });
});

describe("Parts of a unit in use", () => {
    it("can be turned off and on again, and agents hear what is off", async () => {
        const gate = newGate();
        install(gate, { board: view(BOARD) });
        const listed = () => gate.listUnitsForAgent().find(({ id }) => id === "board")!.turned_off;
        assert.equal(listed(), undefined);

        gate.setTurnedOff("board", ["web.search"]);
        assert.deepEqual([usesOf(gate, "board"), listed()], [["bank.read"], ["web.search"]]);
        assert.deepEqual(gate.getUnitForRecall("board")!.turned_off, ["web.search"]);

        const origins = () => gate.accessOrigins("board").map((origin) => [origin.capability_id, "turned_on_at" in origin]);
        assert.deepEqual(origins(), [["bank.read", false]]);
        gate.setTurnedOff("board", []);
        assert.deepEqual([await calls(gate, "board", "web.search"), listed()], ["per_invocation", undefined]);
        assert.deepEqual(origins(), [["bank.read", false], ["web.search", true]]);
        submit(gate, { board: view(BOARD) }, "// other code");
        assert.deepEqual(origins(), [["bank.read", false], ["web.search", true]], "also after an update");
        assert.throws(() => gate.setTurnedOff("board", ["bank.read"]), /can do without/);
    });

    it("bring questions back that the user had switched off for less", async () => {
        const gate = newGate();
        allow(gate, { board: view({ ...BOARD, "news.read": OPTIONAL }) }, { board: ["web.search", "news.read"] });
        gate.setUnasked("board", ["sensitive"]);
        gate.setTurnedOff("board", ["news.read"]);
        assert.equal(await calls(gate, "board", "web.search"), "per_invocation");
    });

    it("can't be turned on if what they do has changed since", () => {
        const gate = newGate();
        allow(gate, { board: view(BOARD) }, { board: ["web.search"] });
        offer(gate, "web.search", { labels: ["external", "untrusted"] });
        assert.throws(() => gate.setTurnedOff("board", []), /changed since/);
        assert.deepEqual(usesOf(gate, "board"), ["bank.read"]);
    });

    it("stay off after a restart, also in an update that waited", (t) => {
        const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-turned-off-"));
        t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
        const before = newGate(stateDir);
        allow(before, { board: view(BOARD), clock: view({ "clock.read": OPTIONAL }) }, { board: ["web.search"] });
        before.approveUnit("clock");
        before.setTurnedOff("clock", ["clock.read"]);
        submit(before, { board: view({ ...BOARD, "news.read": {} }) });

        const after = newGate(stateDir);
        assert.deepEqual([usesOf(after, "board"), usesOf(after, "clock")], [["bank.read"], []]);
        assert.deepEqual(Object.keys(after.getUnit("board")!.waiting!.revision.manifest.uses), ["bank.read", "news.read"]);
        after.setTurnedOff("clock", []);
        assert.deepEqual(usesOf(newGate(stateDir), "clock"), ["clock.read"]);
    });

    it("say that the unit isn't in control of a device that it can't change now", async () => {
        const gate = newGate();
        connectLight(gate);
        install(gate, { lamp: view({ "lighting.color": OPTIONAL, "lighting.state": {} }) });
        const hears = async () => {
            const heard: unknown[] = [];
            const calls = new Subscription();
            const sessionId = gate.calls.openSession("lamp").id;
            for (const capabilityId of [inControlId("lighting"), takeControlId("lighting")]) {
                const result = gate.calls.callAsUnit({ sessionId, capabilityId, input: {} });
                assert.ok(result.status === "ok", JSON.stringify(result));
                calls.add(result.signal$.subscribe(({ value }) => heard.push(value)));
            }
            await new Promise((resolve) => setTimeout(resolve, 20));
            calls.unsubscribe();
            return heard;
        };
        gate.setTurnedOff("lamp", ["lighting.color"]);
        assert.deepEqual(await hears(), [false, false]);
        gate.setTurnedOff("lamp", []);
        assert.ok((await hears()).includes(true));
    });
});

describe("What the user doesn't want when they decline", () => {
    it("is heard by the agent, whose draft goes on without it", () => {
        const gate = newGate();
        submit(gate, { board: view({ "bank.read": {}, "web.search": {} }) }, "// first");
        gate.declineUpdate("board", undefined, { board: ["web.search", "made.up"] });

        const { draft, waiting } = gate.getUnit("board")!;
        assert.equal(waiting, null);
        assert.deepEqual([Object.keys(draft!.manifest.uses), draft!.source], [["bank.read"], "// first"]);
        assert.deepEqual(gate.getUnitForRecall("board")!.unwanted, ["web.search"]);
        const decided = gate.audit.list().find(({ action }) => action === "decline_update");
        assert.deepEqual(decided!.details, { unwanted: ["web.search"] });
    });

    it("makes drafts of all that were declined together", () => {
        const gate = newGate();
        submit(gate, { feed: program({ "bank.read": {}, "web.search": {} }), board: view({ feed: {} }) }, "// both");
        gate.declineUpdate("board", undefined, { feed: ["web.search"] });
        assert.deepEqual(Object.keys(gate.getUnit("feed")!.draft!.manifest.uses), ["bank.read"]);
        assert.equal(gate.getUnit("board")!.draft!.source, "// both");
    });

    it("doesn't have to be said", () => {
        const gate = newGate();
        submit(gate, { board: view(BOARD) });
        gate.declineUpdate("board");
        assert.equal(gate.getUnitForRecall("board")!.unwanted, undefined);
    });
});

describe("The code of a unit", () => {
    it("is told by its types what may be missing", () => {
        const gate = newGate();
        const types = generateDeclarations(environmentOf(view(BOARD), gate.registry));
        assert.match(types, /export const search: \(\(.*\) => .*\) \| undefined;/);
        assert.match(types, /Undefined if the user has turned it off/);
        assert.match(types, /export function read\(/);
    });
});

describe("The routes for what is turned off", () => {
    async function setup() {
        const gate = newGate();
        const auth = new DaemonAuth();
        const app = createDaemonApp(gate, undefined, { auth });
        const post = async (route: string, body: object, token = auth.shellToken) => {
            const res = await app.request(route, {
                method: "POST",
                headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
                body: JSON.stringify(body),
            });
            return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, any> };
        };
        const shown = async () => {
            const res = await app.request("/units", { headers: { Authorization: `Bearer ${auth.shellToken}` } });
            return ((await res.json()) as { units: Record<string, any>[] }).units.find(({ id }) => id === "board")!;
        };
        return { gate, auth, post, shown };
    }

    it("are only for the user", async () => {
        const { gate, auth, post } = await setup();
        install(gate, { board: view(BOARD) });
        const ofBoard = { turned_off: [], installation_id: gate.installationId("board") };
        assert.equal((await post("/units/board/parts", ofBoard, auth.agentToken)).status, 403);
        assert.equal((await post("/units/board/review", { turned_off: {} }, auth.agentToken)).status, 403);
    });

    it("show what each choice comes to, and take the one that the user saw", async () => {
        const { gate, post, shown } = await setup();
        submit(gate, { board: view(BOARD) });
        const all = await shown();
        const asked = (access: Array<{ id: string; asks: string }>) => access.map(({ id, asks }) => `${id}: ${asks}`);
        assert.deepEqual(asked(all.access), ["bank.read: none", "web.search: per_invocation"]);

        const turned_off = { board: ["web.search"] };
        const { units } = (await post("/units/board/review", { turned_off })).body;
        assert.deepEqual(asked(units.board.access), ["bank.read: none"]);
        assert.equal(units.board.turned_off[0].access.id, "web.search");
        assert.equal(units.board.turned_off[0].grant.optional, true);

        const allow = (digest: string) => post("/units/board/approve", { digest, turned_off, unasked: {} });
        assert.equal((await allow(all.approval_digest)).status, 409);
        assert.equal((await allow(units.board.approval_digest)).status, 200);
        const inUse = await shown();
        assert.deepEqual(inUse.approved_turned_off.map((part: any) => part.access.id), ["web.search"]);

        const installation_id = gate.installationId("board");
        assert.equal((await post("/units/board/parts", { turned_off: [], installation_id: "another" })).status, 409);
        assert.equal((await post("/units/board/parts", { turned_off: [], installation_id })).status, 200);
        assert.deepEqual((await shown()).approved_turned_off, []);
        assert.equal((await post("/units/board/parts", { turned_off: ["bank.read"], installation_id })).status, 409);
    });

    it("pass on what the user doesn't want", async () => {
        const { gate, post, shown } = await setup();
        submit(gate, { board: view(BOARD) });
        const { approval_digest: digest } = await shown();
        const { status } = await post("/units/board/decline", { digest, unwanted: { board: ["web.search"] } });
        assert.equal(status, 200);
        assert.deepEqual(gate.getUnitForRecall("board")!.unwanted, ["web.search"]);
    });
});
