import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { ApplicationManifest, CapabilityDescriptor } from "@wyco/core";
import {
    createDaemonApp,
    DaemonAuth,
    DiskAppStore,
    SessionError,
    SessionRegistry,
    untilAborted,
    WycoGate,
} from "../dist/index.js";

const APP_ID = "app_session";
const HOST = "127.0.0.1:3000";

interface Version {
    view?: string;
    watcher?: string;
    viewUses?: string[];
    /** False if the view may not follow the program. */
    follows?: boolean;
}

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

function manifestOf({ viewUses = ["t.read"], follows = true }: Version): ApplicationManifest {
    return {
        id: APP_ID,
        name: "Session",
        version: "1.0.0",
        purpose: "Test sessions",
        capabilities: viewUses.map((id) => ({ id, tier: "full" })),
        components: {
            view: {
                entry: "view.tsx",
                runtime: "browser_iframe",
                allowed_capabilities: viewUses,
                ...(follows ? { allowed_streams: ["watcher"] } : {}),
            },
            watcher: {
                entry: "watcher.ts",
                runtime: "deno_worker",
                allowed_capabilities: [],
                output_schema: { type: "object", properties: {}, additionalProperties: false },
            },
        },
    };
}

function setup(t: TestContext) {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-sessions-"));
    t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

    const calls: string[] = [];
    const streams: AbortSignal[] = [];
    const gate = new WycoGate({ store: new DiskAppStore(stateDir) });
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
    gate.registry.register(capability("t.watch", { shape: "stream" }), async (_input, signal) => {
        streams.push(signal!);
        return (async function* () {
            yield "first";
            // A source that never notices it should stop
            await new Promise(() => {});
        })();
    });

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

    const install = (version: Version = {}) => {
        const manifest = manifestOf(version);
        gate.planApp(manifest);
        const { view = "view", watcher = "watcher" } = version;
        const { status } = gate.submitUpdate(APP_ID, {
            parentId: gate.getApp(APP_ID)!.active?.id ?? null,
            manifest,
            files: {
                view: { source: view, bundle: view },
                watcher: { source: watcher, bundle: watcher },
            },
        });
        if (status !== "active") {
            gate.approveApp(APP_ID);
        }
        return gate.getApp(APP_ID)!.slot;
    };
    const read = (sessionId: string) =>
        gate.invokeAsApp({ sessionId, capabilityId: "t.read", input: {} });
    return { gate, shell, install, read, calls, streams };
}

const isError = (code: string) => (err: unknown) => err instanceof SessionError && err.code === code;

describe("Component sessions (M7)", () => {
    it("refuses a replaced view, even for something its successor may do", async (t) => {
        const { gate, install, read, calls } = setup(t);
        install();
        const old = gate.openSession(APP_ID, "view");
        assert.equal((await read(old.id)).status, "ok");

        install({ view: "new view" });
        assert.equal(old.ended.aborted, true);
        assert.equal((await read(old.id)).code, "SESSION_ENDED");
        assert.deepEqual(calls, ["read"]);
        assert.equal((await read(gate.openSession(APP_ID, "view").id)).status, "ok");
    });

    it("keeps a session whose component did not change, now in the new revision", async (t) => {
        const { gate, install, read } = setup(t);
        const slot = install();
        const view = gate.openSession(APP_ID, "view");
        const watcher = gate.openSession(APP_ID, "watcher");

        install({ watcher: "new program" });
        assert.equal(watcher.ended.aborted, true);
        assert.equal((await read(view.id)).status, "ok");
        assert.equal(gate.callerOf(view.id)?.revisionId, slot.active!.id);
    });

    it("does not bring a session back when the app returns to an earlier version", async (t) => {
        const { gate, install, read } = setup(t);
        install();
        const old = gate.openSession(APP_ID, "view");
        install({ view: "new view" });
        install();
        assert.equal((await read(old.id)).code, "SESSION_ENDED");
    });

    it("only issues a session for an installed component, and for the version in use", (t) => {
        const { gate, install } = setup(t);
        gate.planApp(manifestOf({}));
        assert.throws(() => gate.openSession(APP_ID, "view"), isError("NOT_INSTALLED"));

        const slot = install();
        const { key } = slot.component("view")!;
        assert.equal(gate.openSession(APP_ID, "view", key).component, "view");
        install({ view: "new view" });
        assert.throws(() => gate.openSession(APP_ID, "view", key), isError("OUTDATED"));
    });

    it("ends the oldest views when too many are open, and never a program", (t) => {
        const { install } = setup(t);
        const slot = install();
        const registry = new SessionRegistry();
        const program = registry.open(slot, "watcher");
        const views = Array.from({ length: 201 }, () => registry.open(slot, "view"));
        assert.equal(registry.find(views[0].id), null);
        assert.ok(registry.find(views[1].id));
        assert.ok(registry.find(program.id));
    });

    it("stops a running stream when its view is replaced", { timeout: 5_000 }, async (t) => {
        const { gate, install, streams } = setup(t);
        const version = { viewUses: ["t.watch"] };
        install(version);
        const sessionId = gate.openSession(APP_ID, "view").id;
        const res = await gate.streamAsApp({ sessionId, capabilityId: "t.watch", input: {} });
        assert.ok(res.status === "ok");

        const seen: unknown[] = [];
        for await (const signal of res.stream) {
            seen.push(signal.value);
            setImmediate(() => install({ ...version, view: "new view" }));
        }
        assert.deepEqual(seen, ["first"]);
        assert.equal(streams[0].aborted, true);
    });

    it("withdraws what a replaced view asked, and what was allowed but not yet done", async (t) => {
        const { gate, install, calls } = setup(t);
        const version = { viewUses: ["t.wipe"] };
        install(version);
        const wipe = (sessionId: string, confirmationId?: string) =>
            gate.invokeAsApp({ sessionId, capabilityId: "t.wipe", input: {}, confirmationId });

        const old = gate.openSession(APP_ID, "view").id;
        const allowed = (await wipe(old)).request_id!;
        await gate.decideRequest(allowed, "confirmation", "approve", "t.wipe");
        await wipe(old);
        assert.equal(gate.approvals.list().length, 2);

        install({ ...version, view: "new view" });
        assert.deepEqual(gate.approvals.list(), []);
        const next = gate.openSession(APP_ID, "view").id;
        assert.equal((await wipe(next, allowed)).status, "awaiting_approval");
        assert.deepEqual(calls, []);
    });

    it("does not let one open view use what the user confirmed in another", async (t) => {
        const { gate, install, calls } = setup(t);
        install({ viewUses: ["t.wipe"] });
        const [one, two] = [gate.openSession(APP_ID, "view").id, gate.openSession(APP_ID, "view").id];
        const wipe = (sessionId: string, confirmationId?: string) =>
            gate.invokeAsApp({ sessionId, capabilityId: "t.wipe", input: {}, confirmationId });

        const allowed = (await wipe(one)).request_id!;
        await gate.decideRequest(allowed, "confirmation", "approve", "t.wipe");
        assert.equal((await wipe(two, allowed)).status, "awaiting_approval");
        assert.equal((await wipe(one, allowed)).status, "ok");
        assert.deepEqual(calls, ["wipe"]);
    });

    it("gives the shell a session only for the view it loaded, and takes no other caller", async (t) => {
        const { gate, shell, install } = setup(t);
        const slot = install();
        const open = (view_key?: string) => shell("POST", `/apps/${APP_ID}/sessions`, { view_key });
        const invoke = (body: object) =>
            shell("POST", "/invoke/app", { capability_id: "t.read", input: {}, ...body });

        const { key } = slot.component("view")!;
        const { session_id } = (await (await open(key)).json()) as { session_id: string };
        assert.equal((await invoke({ session_id })).status, 200);
        assert.equal((await invoke({ app_id: APP_ID, component: "view" })).status, 400);
        assert.match(await (await invoke({ session_id: "ses_forged" })).text(), /SESSION_ENDED/);
        assert.equal((await open()).status, 400);
        assert.equal((await open(slot.component("watcher")!.key)).status, 409);
        assert.equal((await shell("POST", "/apps/other/sessions", { view_key: key })).status, 404);

        // The shell may only close views: a program ends when it is stopped
        const program = gate.openSession(APP_ID, "watcher").id;
        await shell("DELETE", `/sessions/${program}`);
        assert.ok(gate.callerOf(program));
        await shell("DELETE", `/sessions/${session_id}`);
        assert.match(await (await invoke({ session_id })).text(), /SESSION_ENDED/);
    });

    it("lets only an allowed, current view follow the program", { timeout: 5_000 }, async (t) => {
        const { gate, shell, install } = setup(t);
        const follow = (id: string) => shell("GET", `/sessions/${id}/streams/watcher/sse`);
        install();
        const session = gate.openSession(APP_ID, "view").id;
        const response = await follow(session);
        assert.equal(response.status, 200);

        install({ follows: false });
        // Ends by itself, now that the view was replaced
        await response.text();
        assert.equal((await follow(session)).status, 410);
        assert.equal((await follow(gate.openSession(APP_ID, "view").id)).status, 403);
    });
});

describe("untilAborted", () => {
    it("passes everything on, and closes a source that is left early", async () => {
        let closed = 0;
        async function* source() {
            try {
                yield 1;
                yield 2;
            } finally {
                closed++;
            }
        }

        const all: number[] = [];
        for await (const n of untilAborted(source(), new AbortController().signal)) {
            all.push(n);
        }
        assert.deepEqual(all, [1, 2]);

        for await (const _ of untilAborted(source(), new AbortController().signal)) {
            break;
        }
        assert.equal(closed, 2);
        for await (const _ of untilAborted(source(), AbortSignal.abort())) {
            assert.fail("already aborted");
        }
    });
});
