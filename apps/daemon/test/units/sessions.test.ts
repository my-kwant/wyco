import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { CapabilityDescriptor } from "@wyco/core";
import { concat, lastValueFrom, NEVER, Observable, of, tap, throwError, toArray } from "rxjs";
import {
    createDaemonApp,
    DaemonAuth,
    DiskUnitStore,
    SessionError,
    SessionRegistry,
    WycoGate,
} from "../../dist/exports.js";
import { openPage, program, runner, submit, view, install as installUnits, type Units } from "../helpers.ts";

const HOST = "127.0.0.1:3000";

function capability(id: string, over: Partial<CapabilityDescriptor>): CapabilityDescriptor {
    return {
        id,
        server_id: "t",
        description: id,
        shape: "request",
        labels: [],
        effect: "none",
        input_schema: { type: "object", properties: {} },
        output_schema: { type: "string" },
        tiers: { full: { reduce: "full" } },
        tier_order: ["full"],
        attested: true,
        ...over,
    };
}

/** A view that may use these. */
const board = (...uses: string[]): Units => ({ board: view(Object.fromEntries(uses.map((id) => [id, {}]))) });
/** A program that a view can follow. */
const watch = (...uses: string[]): Units => ({ watch: program(Object.fromEntries(uses.map((id) => [id, {}]))) });

function setup(t: TestContext) {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-sessions-"));
    t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

    const calls: string[] = [];
    const stopped: string[] = [];
    const gate = new WycoGate({ store: new DiskUnitStore(stateDir) });
    gate.registry.register(capability("t.read", {}), async () => {
        calls.push("read");
        return "value";
    });
    gate.registry.register(
        capability("t.wipe", { shape: "fire", effect: "destructive" }),
        async () => {
            calls.push("wipe");
            return "done";
        },
    );
    gate.registry.register(capability("t.send", { labels: ["external"] }), async () => {
        calls.push("send");
        return "sent";
    });
    gate.registry.register(capability("t.change", { effect: "mutating" }), async () => {
        calls.push("change");
        return "changed";
    });
    gate.registry.register(capability("t.private", { labels: ["sensitive"] }), async () => "private");
    gate.registry.register(capability("t.web", { labels: ["untrusted"] }), async () => "page");
    // Never ends by itself
    const watch$ = new Observable((subscriber) => {
        subscriber.next("first");
        return () => stopped.push("watch");
    });
    gate.registry.register(capability("t.watch", { shape: "stream" }), () => watch$);
    gate.registry.register(capability("t.deploy", { shape: "stream", effect: "mutating" }), () => watch$);
    gate.registry.register(capability("t.once", { shape: "stream" }), () => of("only"));
    gate.registry.register(capability("t.fail", { shape: "stream" }), () => throwError(() => new Error("broken")));

    const auth = new DaemonAuth({ stateDir });
    const app = createDaemonApp(gate, undefined, { auth });
    const shell = async (method: string, route: string, body?: unknown) =>
        app.request(route, {
            method,
            headers: {
                Host: HOST,
                Authorization: `Bearer ${auth.shellToken}`,
                "Content-Type": "application/json",
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });

    // Following a program would start a real one
    gate.runUnitsWith(runner(() => concat(of({ text: "sent" }), NEVER)));
    const install = (units: Units, source?: string) => {
        installUnits(gate, units, source);
        return gate.getUnit("board")!.slot;
    };
    const call = (capabilityId: string, sessionId: string, confirmationId?: string) =>
        gate.calls.invokeAsUnit({ sessionId, capabilityId, input: {}, confirmationId });
    return { gate, shell, install, call, calls, stopped };
}

const isError = (code: string) => (err: unknown) => err instanceof SessionError && err.code === code;

describe("Sessions (M7)", () => {
    it("refuses a replaced view, even for something its successor may do", async (t) => {
        const { gate, install, call, calls } = setup(t);
        install(board("t.read"));
        const old = gate.calls.openSession("board");
        assert.equal((await call("t.read", old.id)).status, "ok");

        install(board("t.read"), "// new");
        assert.equal(old.ended.aborted, true);
        assert.equal((await call("t.read", old.id)).code, "SESSION_ENDED");
        assert.deepEqual(calls, ["read"]);
        assert.equal((await call("t.read", gate.calls.openSession("board").id)).status, "ok");
    });

    it("keeps a session through an update that changes nothing about it, now in the new revision", async (t) => {
        const { gate, install, call } = setup(t);
        const slot = install({ ...board("t.read", "watch"), ...watch() });
        const [open, running] = [gate.calls.openSession("board"), gate.calls.openSession("watch")];
        const before = slot.active!.id;

        install({ board: view({ "t.read": {}, watch: {} }, { purpose: "Show it, said differently" }) });
        assert.notEqual(slot.active!.id, before);
        assert.equal(gate.calls.callerOf(open.id)?.revisionId, slot.active!.id);

        // Only this one is replaced, although the view uses it
        install(watch(), "// new");
        assert.equal(running.ended.aborted, true);
        assert.equal((await call("t.read", open.id)).status, "ok");
    });

    it("ends a view whose calls would now ask less often, since it may hold what they asked about", async (t) => {
        const { gate, install, call, calls } = setup(t);
        const sending = board("t.send", "watch");
        const slot = install({ ...sending, ...watch("t.private") });
        const first = gate.calls.openSession("board");
        const firstKey = slot.current!.key;
        assert.equal((await call("t.send", first.id)).required_confirmation, "per_invocation");

        // Asks for less, so nobody is asked about it
        const { board: update } = submit(gate, { ...sending, ...watch() });
        assert.equal(update!.status, "active");
        assert.equal(first.ended.aborted, true);
        assert.equal((await call("t.send", first.id)).code, "SESSION_ENDED");
        assert.throws(() => gate.calls.openSession("board", firstKey), isError("OUTDATED"));
        assert.deepEqual(calls, []);
        assert.equal((await call("t.send", gate.calls.openSession("board").id)).status, "ok");
    });

    it("ends a view that may hold what others wrote, once its changes would no longer ask", async (t) => {
        const { gate, install, call, calls } = setup(t);
        const changing = board("t.change", "watch");
        install({ ...changing, ...watch("t.web") });
        const old = gate.calls.openSession("board").id;
        assert.equal((await call("t.change", old)).status, "awaiting_approval");

        install({ ...changing, ...watch() });
        assert.equal((await call("t.change", old)).code, "SESSION_ENDED");
        assert.deepEqual(calls, []);
        assert.equal((await call("t.change", gate.calls.openSession("board").id)).status, "ok");
    });

    it("does not bring a session back when the unit returns to an earlier version", async (t) => {
        const { gate, install, call } = setup(t);
        install(board("t.read"));
        const old = gate.calls.openSession("board").id;
        install(board("t.read"), "// new");
        install(board("t.read"));
        assert.equal((await call("t.read", old)).code, "SESSION_ENDED");
    });

    it("only issues a session for an approved unit, and for the version in use", (t) => {
        const { gate, install } = setup(t);
        submit(gate, board("t.read"));
        assert.throws(() => gate.calls.openSession("board"), isError("NOT_INSTALLED"));

        const { key } = install(board("t.read")).current!;
        assert.equal(gate.calls.openSession("board", key).runs, "screen");
        install(board("t.read"), "// new");
        assert.throws(() => gate.calls.openSession("board", key), isError("OUTDATED"));
    });

    it("stops a running stream when its view is replaced", { timeout: 5_000 }, async (t) => {
        const { gate, install, stopped } = setup(t);
        install(board("t.watch"));
        const sessionId = gate.calls.openSession("board").id;
        const res = gate.calls.callAsUnit({ sessionId, capabilityId: "t.watch", input: {} });
        assert.ok(res.status === "ok");

        const replaceView = () => setImmediate(() => install(board("t.watch"), "// new"));
        const seen = await lastValueFrom(res.signal$.pipe(tap(replaceView), toArray()));
        assert.deepEqual(seen.map(({ value }) => value), ["first"]);
        assert.deepEqual(stopped, ["watch"]);
    });

    it("withdraws what a replaced view asked, and what was allowed but not yet done", async (t) => {
        const { gate, install, call, calls } = setup(t);
        install(board("t.wipe"));
        const old = gate.calls.openSession("board").id;
        const allowed = (await call("t.wipe", old)).request_id!;
        await gate.decideRequest(allowed, "confirmation", "approve", "t.wipe");
        await call("t.wipe", old);
        assert.equal(gate.approvals.list().length, 2);

        install(board("t.wipe"), "// new");
        assert.deepEqual(gate.approvals.list(), []);
        const next = gate.calls.openSession("board").id;
        assert.equal((await call("t.wipe", next, allowed)).status, "awaiting_approval");
        assert.deepEqual(calls, []);
    });

    it("does not let one open view use what the user confirmed in another", async (t) => {
        const { gate, install, call, calls } = setup(t);
        install(board("t.wipe"));
        const [one, two] = [gate.calls.openSession("board").id, gate.calls.openSession("board").id];

        const allowed = (await call("t.wipe", one)).request_id!;
        await gate.decideRequest(allowed, "confirmation", "approve", "t.wipe");
        assert.equal((await call("t.wipe", two, allowed)).status, "awaiting_approval");
        assert.equal((await call("t.wipe", one, allowed)).status, "ok");
        assert.deepEqual(calls, ["wipe"]);
    });

    it("gives the shell a session only for the view it loaded, and takes no other caller", async (t) => {
        const { gate, shell, install } = setup(t);
        const { key } = install({ ...board("t.read"), ...watch() }).current!;
        const page = await openPage((route) => shell("GET", route));
        const open = (view_key?: string, id = "board", page_id = page.id) =>
            shell("POST", `/units/${id}/sessions`, { view_key, page_id });
        const invoke = (body: object) =>
            shell("POST", "/invoke/unit", { capability_id: "t.read", input: {}, ...body });

        const { session_id } = (await (await open(key)).json()) as { session_id: string };
        assert.equal((await invoke({ session_id })).status, 200);
        assert.equal((await invoke({ unit_id: "board" })).status, 400);
        assert.match(await (await invoke({ session_id: "ses_forged" })).text(), /SESSION_ENDED/);
        assert.equal((await open()).status, 400);
        assert.equal((await open("another version")).status, 409);
        assert.equal((await open(gate.getUnit("watch")!.slot.current!.key, "watch")).status, 400);
        assert.equal((await open(key, "other")).status, 404);
        // The session would outlast a page that isn't connected
        assert.match(await (await open(key, "board", "another page")).text(), /NOT_CONNECTED/);

        // The shell may only close views: a program ends when it is stopped
        const running = gate.calls.openSession("watch").id;
        await shell("DELETE", `/sessions/${running}`);
        assert.ok(gate.calls.callerOf(running));
        await shell("DELETE", `/sessions/${session_id}`);
        assert.match(await (await invoke({ session_id })).text(), /SESSION_ENDED/);
    });
});

describe("What a page of the shell follows", { timeout: 5_000 }, () => {
    async function open(t: TestContext, ...uses: string[]) {
        const parts = setup(t);
        const slot = parts.install({ ...board(...uses), ...watch() });
        const page = await openPage((route) => parts.shell("GET", route));
        const openView = async () => {
            const body = { view_key: slot.current!.key, page_id: page.id };
            const res = await parts.shell("POST", "/units/board/sessions", body);
            return ((await res.json()) as { session_id: string }).session_id;
        };
        const follow = async (session_id: string, capability_id: string, stream_id: string) => {
            const body = { session_id, capability_id, stream_id };
            return (await parts.shell("POST", "/invoke/unit/stream", body)).text();
        };
        return { ...parts, page, openView, follow };
    }

    it("arrives over its one connection, each stream by its own ID", async (t) => {
        const { page, openView, follow, stopped } = await open(t, "t.watch", "t.once", "t.fail");
        const session = await openView();
        for (const id of ["watch", "once", "fail"]) {
            assert.equal(await follow(session, `t.${id}`, `stream-${id}`), `{"status":"ok"}`);
        }
        await page.hears(/"stream-watch","signal":\{"value":"first"/);
        await page.hears(/"stream-once","signal":\{"value":"only".*"stream-once","end":\{"status":"ok"\}/s);
        await page.hears(/"stream-fail","end":\{"status":"error"/);
        assert.deepEqual(stopped, [], "the others go on");
    });

    it("stops when the view gives up on it", async (t) => {
        const { gate, openView, follow, shell, stopped } = await open(t, "t.watch");
        const session = await openView();
        await follow(session, "t.watch", "one");
        await follow(session, "t.watch", "two");
        await shell("DELETE", "/invoke/unit/stream/one");
        assert.deepEqual(stopped, ["watch"]);
        assert.ok(gate.calls.callerOf(session));
    });

    it("ends with the page, and so do the sessions of its views", async (t) => {
        const { gate, page, openView, follow, stopped } = await open(t, "t.watch", "t.deploy");
        const views = [await openView(), await openView()];
        await follow(views[0], "t.watch", "one");
        assert.equal(await follow(views[1], "t.deploy", "two"), `{"status":"ok"}`);
        await page.close();
        assert.deepEqual(stopped, ["watch", "watch"]);
        assert.deepEqual(views.map((id) => gate.calls.callerOf(id)), [null, null]);
        assert.match(await follow(views[0], "t.watch", "three"), /SESSION_ENDED/);
        assert.equal(await openView(), undefined, "a closed page gets no new one either");
    });

    it("leaves other pages alone", async (t) => {
        const { gate, page, openView, shell } = await open(t);
        const session = await openView();
        const other = await openPage((route) => shell("GET", route), "other");
        await other.close();
        assert.ok(gate.calls.callerOf(session));
        await page.close();
        assert.equal(gate.calls.callerOf(session), null);
    });

    it("is only what an allowed, current view may follow", async (t) => {
        const { gate, page, openView, follow, install } = await open(t, "watch");
        const session = await openView();
        assert.equal(await follow(session, "watch", "one"), `{"status":"ok"}`);
        await page.hears(/"one","signal":.*sent/);

        install(board());
        // Ends by itself, now that the view was replaced
        await page.hears(/"one","end":\{"status":"error","code":"SESSION_ENDED"/);
        assert.match(await follow(session, "watch", "two"), /SESSION_ENDED/);
        assert.match(await follow(await openView(), "watch", "three"), /FORBIDDEN_CAPABILITY/);

        // Nor is a program, which has no page
        assert.match(await follow(gate.calls.openSession("watch").id, "t.read", "four"), /SESSION_ENDED/);
    });
});
