import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { CapabilityDescriptor, DecisionRecord } from "@wyco/core";
import { Observable, Subject } from "rxjs";
import {
    AuditLog,
    DaemonAuth,
    DiskAppStore,
    WorkerSupervisor,
    WycoGate,
    createDaemonApp,
    parseWycoYaml,
} from "../../dist/exports.js";

const CAPABILITIES: Array<Partial<CapabilityDescriptor> & { id: string }> = [
    { id: "nas.shares" },
    { id: "nas.metrics", shape: "stream" },
    { id: "nas.fan", effect: "mutating" },
    { id: "web.search", labels: ["external"] },
];
const VIEW = "export default function View() { return <p>Shares</p>; }";
/** Goes on for ever, tells the user something, and writes one error. */
const PROGRAM = `
import { map, tap, timer } from "rxjs";
import { notify } from "@wyco/core";
const g = globalThis as unknown as { console: { error(text: string): void } };
g.console.error("private detail");
export default timer(0, 30).pipe(tap((n) => { if (n === 0) notify("info", "Hello"); }), map(() => ({})));`;

function manifestOf(id: string, uses = ["nas.shares"], hasProgram = false, limit?: number) {
    return {
        id,
        name: id,
        version: "1.0.0",
        purpose: "Try to remove it",
        capabilities: uses.map((capability) => ({
            id: capability,
            tier: "full",
            used_by: ["view"],
            max_calls_per_minute: limit,
        })),
        components: {
            view: {},
            ...(hasProgram ? { watcher: { output_schema: { type: "object" } } } : {}),
        },
    };
}

function start(stateDir: string, sources = ["nas", "web"], says: Partial<CapabilityDescriptor> = {}) {
    const gate = new WycoGate({
        store: new DiskAppStore(stateDir),
        audit: new AuditLog(path.join(stateDir, "audit.jsonl")),
    });
    gate.registry.loadConfig(parseWycoYaml(""));
    /** What `nas.fan` answers with, once it is done. */
    const fan$ = new Subject<unknown>();

    const offerOf = (source: string, over: Partial<CapabilityDescriptor> = {}) =>
        CAPABILITIES.filter(({ id }) => id.startsWith(`${source}.`)).map((capability) => {
            const descriptor: CapabilityDescriptor = {
                server_id: source,
                description: capability.id,
                shape: "request",
                labels: [],
                effect: "none",
                input_schema: { type: "object", properties: {} },
                output_schema: {},
                tiers: { full: { reduce: "full" } },
                tier_order: ["full"],
                attested: true,
                ...capability,
                ...over,
            };
            const invoker = (): Observable<unknown> | Promise<unknown> => {
                if (capability.id === "nas.fan") return fan$;
                return capability.shape === "stream" ? new Observable((s) => s.next(1)) : Promise.resolve([]);
            };
            return { descriptor, declared: descriptor, invoker };
        });
    for (const source of sources) {
        gate.registry.connect(source, offerOf(source, says));
    }
    gate.hydrateFromStore();

    const supervisor = new WorkerSupervisor(gate);
    const auth = new DaemonAuth();
    const http = createDaemonApp(gate, supervisor, { auth });
    const as = (token: string) => async (method: string, route: string, body?: unknown) => {
        const res = await http.request(route, {
            method,
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        return { status: res.status, body: (await res.json()) as Record<string, any> };
    };
    const shell = as(auth.shellToken);
    const agent = as(auth.agentToken);

    const submit = async (manifest: ReturnType<typeof manifestOf>) => {
        await agent("POST", "/apps/plan", manifest);
        const watcher = manifest.components.watcher && PROGRAM;
        const { body } = await agent("POST", `/apps/${manifest.id}/source`, { view: VIEW, watcher });
        assert.equal(body.ok, true, JSON.stringify(body));
    };
    return {
        gate,
        supervisor,
        shell,
        agent,
        fan$,
        submit,
        install: async (id: string, uses?: string[], hasProgram = false) => {
            await submit(manifestOf(id, uses, hasProgram));
            gate.approveApp(id);
        },
        remove: (id = "notes") => shell("DELETE", `/apps/${id}`),
        /** What the source says from now on. */
        change: (source: string, over?: Partial<CapabilityDescriptor>) =>
            gate.registry.replace(source, offerOf(source, over)),
    };
}

function setup(t: TestContext) {
    t.mock.method(console, "error", () => {});
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-remove-"));
    const daemon = start(stateDir);
    t.after(async () => {
        await daemon.supervisor.shutdown();
        fs.rmSync(stateDir, { recursive: true, force: true });
    });
    const inFolder = (name: string) => {
        const dir = path.join(stateDir, name);
        return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
    };
    return { stateDir, inFolder, ...daemon };
}

async function until(isDone: () => boolean): Promise<void> {
    for (let i = 0; !isDone(); i++) {
        assert.ok(i < 250, "It did not happen in 5 seconds");
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
}

describe("Removing an app", () => {
    it("deletes what is saved of it, and leaves other apps and the history alone", async (t) => {
        const { gate, stateDir, inFolder, install, remove, shell, agent } = setup(t);
        await install("notes", ["nas.shares", "web.search"]);
        await install("other");
        const [removed] = [gate.getApp("notes")!.active!];

        assert.deepEqual(await remove(), { status: 200, body: { ok: true, files_deleted: true } });

        assert.deepEqual(gate.listApps().map(({ id }) => id), ["other"]);
        assert.deepEqual(inFolder("apps"), ["other"]);
        assert.equal(inFolder("environments").length, 1);
        assert.equal((await agent("GET", "/apps/notes")).status, 404);

        const { records } = (await shell("GET", "/audit")).body as { records: DecisionRecord[] };
        const last = records.at(-1)!;
        assert.deepEqual(
            [last.actor, last.action, last.outcome, last.trace?.revision_id],
            ["user", "remove_app:notes", "granted", removed.id],
        );
        assert.ok(records.some(({ action, trace }) => action === "approve_manifest" && trace?.app_id === "notes"));
        assert.deepEqual(start(stateDir).gate.listApps().map(({ id }) => id), ["other"]);
    });

    it("doesn't touch another app that has its ID by now", async (t) => {
        const { gate, install, remove, shell } = setup(t);
        await install("notes");
        const [shown] = (await shell("GET", "/apps")).body.apps;
        assert.equal(shown.installation_id, gate.getApp("notes")!.active!.installation_id);
        const removeShown = () => shell("DELETE", `/apps/notes?installation_id=${shown.installation_id}`);

        await remove();
        await install("notes");
        assert.equal((await removeShown()).status, 409);
        // An app that was only planned has no such ID
        assert.equal((await shell("DELETE", "/apps/notes?installation_id=")).status, 409);
        assert.ok(gate.getApp("notes")?.active);

        gate.planApp(manifestOf("plan"));
        assert.equal((await shell("DELETE", "/apps/plan?installation_id=")).status, 200);
    });

    it("is not open to agents", async (t) => {
        const { gate, install, agent } = setup(t);
        await install("notes");

        const { status, body } = await agent("DELETE", "/apps/notes");
        assert.deepEqual([status, body.code], [403, "SHELL_ONLY"]);
        assert.ok(gate.getApp("notes")?.active);
    });

    it("keeps an environment that another app needs, also one that can't be loaded", async (t) => {
        const { stateDir, inFolder, install, remove } = setup(t);
        await install("notes");
        await install("other");
        await install("damaged");
        const installation = path.join(stateDir, "apps/damaged/installation.json");
        const intact = fs.readFileSync(installation);
        fs.writeFileSync(installation, "{");

        // Its source is away, so nothing could bring back a lost record
        const later = start(stateDir, []);
        assert.equal(later.gate.getApp("damaged"), undefined);
        await later.remove("notes");
        await later.remove("other");
        assert.equal(inFolder("environments").length, 1);

        fs.writeFileSync(installation, intact);
        assert.ok(start(stateDir, []).gate.getApp("damaged")?.active);
        await remove("damaged");
        assert.deepEqual(inFolder("environments"), []);
    });

    it("ends its view, its program and its questions at once", async (t) => {
        const { gate, supervisor, install, remove, shell, agent, inFolder } = setup(t);
        await install("notes", ["nas.shares", "nas.metrics", "web.search"], true);
        await shell("POST", "/apps/notes/start");
        await until(() => supervisor.getNotifications().length > 0 && supervisor.getGatedErrors("notes").length > 0);
        const { id: sessionId } = gate.openSession("notes", "view");
        const stream = gate.callAsApp({ sessionId, capabilityId: "nas.metrics", input: {} });
        assert.equal(stream.status, "ok");
        let hasEnded = false;
        if (stream.status === "ok") {
            stream.signal$.subscribe({ complete: () => (hasEnded = true) });
        }
        const privileged = await shell("GET", "/requests");
        assert.deepEqual(privileged.body.requests, []);
        const open = await agent("POST", "/apps/notes/open", { props: { title: "Mine" } });
        assert.equal(open.status, 202);

        const removal = remove();
        await until(() => gate.getApp("notes") === undefined);
        assert.equal(hasEnded, true);
        assert.deepEqual(await gate.invokeAsApp({ sessionId, capabilityId: "nas.shares", input: {} }), {
            status: "error",
            code: "SESSION_ENDED",
            message: "This version of the app is no longer in use",
        });
        assert.deepEqual(gate.approvals.collect(open.body.request_id), { status: "expired" });

        assert.equal((await removal).status, 200);
        assert.equal(supervisor.isRunning("notes"), false);
        assert.deepEqual(supervisor.getNotifications(), []);
        assert.deepEqual(supervisor.getGatedErrors("notes"), []);
        assert.deepEqual(supervisor.getRecentEmissions("notes"), []);
        assert.deepEqual(inFolder("apps"), []);
    });

    it("withdraws new props for an app that never had a view in use", async (t) => {
        const { gate, submit, remove, agent } = setup(t);
        await submit(manifestOf("notes", ["web.search"]));
        const { body } = await agent("POST", "/apps/notes/source", { view: VIEW, props: { title: "Mine" } });
        assert.equal(body.props_status, "awaiting_approval");

        await remove();
        assert.deepEqual(gate.approvals.collect(body.request_id), { status: "expired" });
    });

    it("takes its answers that were held back off the user's list", async (t) => {
        const { stateDir } = setup(t);
        const { gate, install, remove } = start(stateDir, ["nas"], { output_schema: { type: "object" } });
        await install("notes");
        const { id: sessionId } = gate.openSession("notes", "view");
        await gate.invokeAsApp({ sessionId, capabilityId: "nas.shares", input: {} });
        assert.equal(gate.listShellErrors().length, 1);

        await remove();
        assert.deepEqual(gate.listShellErrors(), []);
    });

    it("doesn't put an answer on that list that was held back later", async (t) => {
        const { stateDir } = setup(t);
        const { gate, install, remove, fan$ } = start(stateDir, ["nas"], { output_schema: { type: "object" } });
        await install("notes", ["nas.fan"]);
        const { id: sessionId } = gate.openSession("notes", "view");
        const call = gate.invokeAsApp({ sessionId, capabilityId: "nas.fan", input: {} });

        await remove();
        await install("notes", ["nas.fan"]);
        fan$.next("done");
        assert.equal((await call).code, "ANSWER_HELD");
        assert.deepEqual(gate.listShellErrors(), []);
    });

    it("lets an action finish that has begun", async (t) => {
        const { gate, install, remove, fan$ } = setup(t);
        await install("notes", ["nas.fan"]);
        const { id: sessionId } = gate.openSession("notes", "view");
        const call = gate.invokeAsApp({ sessionId, capabilityId: "nas.fan", input: {} });

        await remove();
        assert.equal(fan$.observed, true);
        fan$.next("done");
        assert.equal((await call).status, "ok");
    });

    it("gives a new app with its ID nothing of the old one", async (t) => {
        const { gate, stateDir, supervisor, install, submit, remove, shell, agent, change } = setup(t);
        await install("notes", ["nas.shares"], true);
        await agent("POST", "/apps/notes/open", { props: { title: "Mine" } });
        await shell("POST", "/apps/notes/start");
        await until(() => supervisor.getNotifications().length > 0);
        const before = gate.getApp("notes")!.active!;
        // Paused: its program is to go on once the source is back to what it was
        change("nas", { labels: ["sensitive"] });
        await until(() => !supervisor.isRunning("notes"));

        await remove();
        change("nas");
        await submit(manifestOf("notes", ["nas.shares"], true));

        const { active, waiting, props, declined, lost, lifecycle } = gate.getApp("notes")!;
        assert.deepEqual({ active, props, declined, lost, lifecycle }, {
            active: null,
            props: {},
            declined: null,
            lost: null,
            lifecycle: "planned",
        });
        assert.equal(waiting?.revision.number, 1);
        assert.notEqual(waiting?.revision.installation_id, before.installation_id);
        assert.equal(start(stateDir).gate.getApp("notes")?.active, null);

        gate.approveApp("notes");
        await new Promise((resolve) => setTimeout(resolve, 300));
        assert.equal(supervisor.isRunning("notes"), false, "nobody started it");
        assert.equal((await shell("GET", "/apps/notes/revisions")).body.revisions.length, 1);
        const status = (await shell("GET", "/apps/notes/status")).body;
        assert.deepEqual([status.notifications, status.gated_errors, status.recent_emissions], [[], [], []]);
    });

    it("gives a new app calls of its own", async (t) => {
        const { gate, submit, remove } = setup(t);
        const call = async () => {
            await submit(manifestOf("notes", ["nas.shares"], false, 1));
            gate.approveApp("notes");
            const { id: sessionId } = gate.openSession("notes", "view");
            const params = { sessionId, capabilityId: "nas.shares", input: {} };
            return [await gate.invokeAsApp(params), await gate.invokeAsApp(params)].map(({ status }) => status);
        };
        assert.deepEqual(await call(), ["ok", "rate_limited"]);
        await remove();
        assert.deepEqual(await call(), ["ok", "rate_limited"]);
    });

    it("says nothing about a new app once the old program has ended", async (t) => {
        const { gate, supervisor, install, shell } = setup(t);
        await install("notes", undefined, true);
        await shell("POST", "/apps/notes/start");
        gate.removeApp("notes");
        gate.planApp(manifestOf("notes"));
        assert.equal(supervisor.isRunning("notes"), true);

        await until(() => !supervisor.isRunning("notes"));
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.equal(gate.getApp("notes")?.lifecycle, "planned");
    });

    it("isn't undone by what was being built for it", async (t) => {
        const { gate, inFolder, submit, remove, agent } = setup(t);
        await submit(manifestOf("notes"));
        const send = () => agent("POST", "/apps/notes/source", { view: `${VIEW}\n// Sent before` });
        const sent = [send(), send()];
        await new Promise((resolve) => setTimeout(resolve, 5));

        assert.equal((await remove()).status, 200);
        await agent("POST", "/apps/plan", { ...manifestOf("notes"), name: "Another app" });
        for (const { status, body } of await Promise.all(sent)) {
            assert.deepEqual([status, body], [404, { code: "NOT_FOUND", error: 'The user removed "notes". Ask them before you plan it again' }]);
        }
        assert.equal(gate.getApp("notes")?.waiting, null);
        assert.deepEqual(gate.getApp("notes")?.sources, {});
        assert.deepEqual(inFolder("apps/notes"), ["meta.json"]);
    });

    it("isn't undone by wyco building it again after its approval was lost", async (t) => {
        const { stateDir, install } = setup(t);
        await install("notes");
        fs.rmSync(path.join(stateDir, "environments"), { recursive: true });

        // Starts to build it at once, for the user to allow again
        const { gate, remove, agent } = start(stateDir, ["nas"], { labels: ["untrusted"] });
        assert.ok(gate.getApp("notes")?.lost);
        await new Promise((resolve) => setTimeout(resolve, 5));
        const logged = t.mock.method(console, "error", () => {});
        await remove();
        await agent("POST", "/apps/plan", { ...manifestOf("notes"), name: "Another app" });
        await agent("POST", "/apps/notes/source", {});
        assert.equal(gate.getApp("notes")?.waiting, null);
        assert.deepEqual(logged.mock.calls, []);
    });

    it("doesn't start its program again if an update was just replacing it", async (t) => {
        const { gate, supervisor, install, remove, shell, agent } = setup(t);
        await install("notes", undefined, true);
        await shell("POST", "/apps/notes/start");
        const { body } = await agent("POST", "/apps/notes/source", { watcher: `${PROGRAM}\n// Update` });
        assert.equal(body.update, "active");

        const logged = t.mock.method(console, "error", () => {});
        await remove();
        assert.equal(supervisor.isRunning("notes"), false);
        assert.equal(gate.getApp("notes"), undefined);
        assert.deepEqual(logged.mock.calls.map(({ arguments: [text] }) => text), []);
    });

    it("happens once, however often it is asked for", async (t) => {
        const { gate, install, remove } = setup(t);
        await install("notes", undefined, true);

        const answers = await Promise.all([remove(), remove()]);
        assert.deepEqual(answers.map(({ status }) => status), [200, 404]);
        const removals = gate.audit.list().filter(({ action }) => action === "remove_app:notes");
        assert.equal(removals.length, 1);
    });

    it("changes nothing if its folder can't be taken away", async (t) => {
        const { gate, stateDir, supervisor, install, remove, shell } = setup(t);
        await install("notes", undefined, true);
        await shell("POST", "/apps/notes/start");
        const { id: sessionId } = gate.openSession("notes", "view");

        for (const mode of [0o555, 0o000]) {
            fs.chmodSync(path.join(stateDir, "apps"), mode);
            const { status, body } = await remove();
            fs.chmodSync(path.join(stateDir, "apps"), 0o755);
            assert.equal(status, 500);
            assert.match(body.error, /^Could not remove "notes": EACCES: permission denied, rename /);
        }
        assert.ok(gate.callerOf(sessionId));
        assert.equal(supervisor.isRunning("notes"), true);
        assert.ok(!gate.audit.list().some(({ action }) => action === "remove_app:notes"));

        assert.equal((await remove()).status, 200);
    });

    it("says so if files are left, and deletes them at the next start", async (t) => {
        const { stateDir, inFolder, install, remove } = setup(t);
        await install("notes");
        fs.chmodSync(path.join(stateDir, "apps/notes"), 0o555);

        assert.deepEqual((await remove()).body, { ok: true, files_deleted: false });
        const [left] = inFolder("apps");
        assert.match(left!, /^\.removed-/);
        assert.ok(inFolder(`apps/${left}`).includes("meta.json"));
        // It looks like an app, but is none any more
        assert.deepEqual(start(stateDir).gate.listApps(), []);

        fs.chmodSync(path.join(stateDir, "apps", left!), 0o755);
        assert.deepEqual(start(stateDir).gate.listApps(), []);
        assert.deepEqual([inFolder("apps"), inFolder("environments")], [[], []]);
    });

    it("deletes one app although files of another are left", async (t) => {
        const { stateDir, inFolder, install, remove } = setup(t);
        await install("stuck");
        await install("notes");
        fs.chmodSync(path.join(stateDir, "apps/stuck"), 0o555);
        await remove("stuck");
        const left = inFolder("apps").filter((name) => name.startsWith("."));

        assert.deepEqual((await remove()).body, { ok: true, files_deleted: true });
        assert.deepEqual(inFolder("apps"), left);
        fs.chmodSync(path.join(stateDir, "apps", left[0]!), 0o755);
    });

    it("waits with the files if it can't tell what another app needs", async (t) => {
        const { stateDir, inFolder, install, remove } = setup(t);
        await install("notes");
        await install("other", ["web.search"]);
        const revisions = path.join(stateDir, "apps/other/revisions");
        fs.chmodSync(revisions, 0o000);
        const { body } = await remove();
        fs.chmodSync(revisions, 0o755);

        assert.deepEqual(body, { ok: true, files_deleted: false });
        assert.equal(inFolder("environments").length, 2);
        assert.ok(start(stateDir).gate.getApp("other")?.active);
        assert.deepEqual([inFolder("apps"), inFolder("environments").length], [["other"], 1]);
    });

    it("goes through if the history can't be written, and is noted once there is room", async (t) => {
        const { gate, install, remove } = setup(t);
        const append = t.mock.method(fs, "appendFileSync");
        const failFor = (times: number) => {
            for (let i = 0; i < times; i++) {
                append.mock.mockImplementationOnce(() => {
                    throw new Error("ENOSPC");
                }, append.mock.callCount() + i);
            }
        };
        const noted = () => gate.audit.list().filter(({ action }) => action === "remove_app:notes").length;

        await install("notes");
        failFor(1);
        assert.equal((await remove()).status, 200);
        assert.equal(noted(), 1);

        await install("notes");
        failFor(2);
        assert.equal((await remove()).status, 200);
        assert.equal(noted(), 1);
        assert.equal(gate.getApp("notes"), undefined);
    });

    it("works if the user has already deleted the folder", async (t) => {
        const { gate, inFolder, stateDir, install, remove } = setup(t);
        await install("notes");
        fs.rmSync(path.join(stateDir, "apps/notes"), { recursive: true });

        assert.equal((await remove()).status, 200);
        assert.deepEqual([gate.listApps(), inFolder("apps")], [[], []]);
    });

    it("no longer counts for who follows the apps", async (t) => {
        const { gate, install, remove } = setup(t);
        await install("notes");
        await install("other");
        const before: string[] = [];
        gate.slots$.subscribe(({ appId }) => before.push(appId));

        await remove();
        const after: string[] = [];
        gate.slots$.subscribe(({ appId }) => after.push(appId));
        await install("notes");
        assert.deepEqual([before, after], [["notes", "other", "notes"], ["other", "notes"]]);
    });
});
