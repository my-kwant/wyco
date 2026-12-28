import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { ApplicationManifest } from "@wyco/core";
import {
    DaemonAuth,
    DiskAppStore,
    POLICY,
    RenderChecker,
    RevisionError,
    RevisionStore,
    USER,
    WorkerSupervisor,
    SubmissionQueue,
    WycoGate,
    approvedAccess,
    createDaemonApp,
    diffManifestEscalation,
    resolveEnvironments,
    type CapabilityRegistry,
    findBrowser,
    safeAppDirName,
    type PersistedAppRecord,
    type RevisionErrorCode,
} from "../../dist/exports.js";

const APP_ID = "app_probe";

const WATCHER = {
    entry: "watcher.ts",
    runtime: "deno_worker" as const,
    output_schema: { type: "object", properties: {}, additionalProperties: false },
};

function manifest(version: string, extra: object = {}): ApplicationManifest {
    return {
        id: APP_ID,
        name: "Probe",
        version,
        purpose: "Try out updates",
        capabilities: [],
        components: {
            view: { entry: "view.tsx", runtime: "browser_iframe" },
            ...extra,
        },
    };
}

function files(text: string) {
    return { view: { source: `source of ${text}`, bundle: `bundle of ${text}` } };
}

function savedApp(overrides: Partial<PersistedAppRecord> = {}): PersistedAppRecord {
    return {
        id: APP_ID,
        lifecycle: "approved",
        plannedManifest: manifest("1.0.0"),
        frozenManifest: manifest("1.0.0"),
        props: {},
        sources: { view: "saved view" },
        updated_at: 1,
        ...overrides,
    };
}

function tempStore(t: TestContext) {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-revisions-"));
    t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
    return { stateDir, store: new RevisionStore(stateDir), appDir: path.join(stateDir, "apps", APP_ID) };
}

function throwsCode(code: RevisionErrorCode, run: () => unknown): void {
    assert.throws(run, (err: unknown) => err instanceof RevisionError && err.code === code);
}

describe("Revision store (M7)", () => {
    it("keeps the active revision until an update is activated, and survives a restart", (t) => {
        const { stateDir, store } = tempStore(t);
        const first = store.propose(APP_ID, { parentId: null, manifest: manifest("1.0.0"), files: files("one") });
        assert.equal(store.active(APP_ID), null);
        store.activate(APP_ID, first.id, "user");

        const second = store.propose(APP_ID, { parentId: first.id, manifest: manifest("2.0.0"), files: files("two") });
        assert.equal(store.active(APP_ID)?.id, first.id);
        assert.deepEqual(new RevisionStore(stateDir).waiting(APP_ID), second);

        store.activate(APP_ID, second.id, "user");
        assert.equal(store.waiting(APP_ID), null);
        const reopened = new RevisionStore(stateDir);
        assert.deepEqual(reopened.active(APP_ID), second);
        assert.deepEqual(reopened.get(APP_ID, first.id), first);
        assert.deepEqual(reopened.list(APP_ID).map((r) => r.number), [2, 1]);
        assert.equal(first.installation_id, second.installation_id);
    });

    it("refuses an update made against a revision that is no longer active", (t) => {
        const { store } = tempStore(t);
        const first = store.propose(APP_ID, { parentId: null, manifest: manifest("1.0.0"), files: files("one") });
        store.activate(APP_ID, first.id, "user");
        const second = store.propose(APP_ID, { parentId: first.id, manifest: manifest("2.0.0"), files: files("two") });
        store.activate(APP_ID, second.id, "user");

        throwsCode("STALE_PARENT", () =>
            store.propose(APP_ID, { parentId: first.id, manifest: manifest("3.0.0"), files: files("late") }),
        );
        assert.equal(store.active(APP_ID)?.id, second.id);
        assert.equal(store.waiting(APP_ID), null);
    });

    it("lets a newer update replace the waiting one, so approving the old one fails", (t) => {
        const { store } = tempStore(t);
        const first = store.propose(APP_ID, { parentId: null, manifest: manifest("1.0.0"), files: files("one") });
        store.activate(APP_ID, first.id, "user");

        const shown = store.propose(APP_ID, { parentId: first.id, manifest: manifest("2.0.0"), files: files("a") });
        const newer = store.propose(APP_ID, { parentId: first.id, manifest: manifest("2.0.1"), files: files("b") });

        throwsCode("NOT_WAITING", () => store.activate(APP_ID, shown.id, "user"));
        throwsCode("NOT_WAITING", () => store.decline(APP_ID, shown.id));
        assert.equal(store.active(APP_ID)?.id, first.id);
        assert.equal(store.waiting(APP_ID)?.id, newer.id);
    });

    it("declines an update for good, and leaves the active revision alone", (t) => {
        const { stateDir, store } = tempStore(t);
        const first = store.propose(APP_ID, { parentId: null, manifest: manifest("1.0.0"), files: files("one") });
        store.activate(APP_ID, first.id, "user");
        const second = store.propose(APP_ID, { parentId: first.id, manifest: manifest("2.0.0"), files: files("two") });

        store.decline(APP_ID, second.id);
        assert.equal(store.waiting(APP_ID), null);
        assert.equal(store.active(APP_ID)?.id, first.id);
        throwsCode("NOT_WAITING", () => store.activate(APP_ID, second.id, "user"));

        const third = store.propose(APP_ID, { parentId: first.id, manifest: manifest("2.1.0"), files: files("three") });
        store.activate(APP_ID, third.id, "user");

        const listed = new RevisionStore(stateDir).list(APP_ID);
        assert.deepEqual(listed.map((r) => [r.number, r.status]), [[3, "active"], [2, "declined"], [1, "previous"]]);
        assert.deepEqual(listed.map((r) => r.decision?.by), ["user", "user", "user"]);
    });

    it("refuses an update with a component missing", (t) => {
        const { store } = tempStore(t);
        const withWatcher = manifest("1.0.0", { watcher: WATCHER });

        throwsCode("INCOMPLETE", () =>
            store.propose(APP_ID, { parentId: null, manifest: withWatcher, files: files("one") }),
        );
        assert.deepEqual(store.list(APP_ID), []);
    });

    it("refuses a revision whose files changed on disk, and keeps the active one", (t) => {
        const { store, appDir } = tempStore(t);
        const first = store.propose(APP_ID, { parentId: null, manifest: manifest("1.0.0"), files: files("one") });
        store.activate(APP_ID, first.id, "user");
        const second = store.propose(APP_ID, { parentId: first.id, manifest: manifest("2.0.0"), files: files("two") });

        const component = path.join(appDir, "revisions", second.id, "view.component.json");
        fs.writeFileSync(component, JSON.stringify({ source: "source of two", bundle: "swapped" }));

        throwsCode("CORRUPT", () => store.activate(APP_ID, second.id, "user"));
        assert.equal(store.active(APP_ID)?.id, first.id);

        // A damaged update can still be cleared away
        store.decline(APP_ID, second.id);
        assert.equal(store.waiting(APP_ID), null);
    });

    it("ignores interrupted writes", (t) => {
        const { store, appDir } = tempStore(t);
        const first = store.propose(APP_ID, { parentId: null, manifest: manifest("1.0.0"), files: files("one") });
        store.activate(APP_ID, first.id, "user");

        fs.mkdirSync(path.join(appDir, "revisions", ".tmp-rev_unfinished"));
        fs.writeFileSync(path.join(appDir, "installation.json.tmp"), "{ \"id\":");

        assert.equal(store.active(APP_ID)?.id, first.id);
        assert.equal(store.list(APP_ID).length, 1);
    });

    it("does not let an ID name another path", (t) => {
        const { store } = tempStore(t);
        store.propose(APP_ID, { parentId: null, manifest: manifest("1.0.0"), files: files("one") });

        throwsCode("NOT_FOUND", () => store.get(APP_ID, "../revisions"));
        assert.equal(safeAppDirName(".."), "_");
        assert.equal(safeAppDirName("app.v1"), "app.v1");
    });
});

const READ = { id: "notes.list", tier: "full", used_by: ["view" as const] };

function registerRead(registry: CapabilityRegistry): void {
    registry.register(
        {
            id: READ.id,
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
}

const viewSource = (text: string) => `export default function View() { return <p>${text}</p>; }`;

const EMITTING_WATCHER = {
    ...WATCHER,
    output_schema: {
        type: "object",
        properties: { from: { type: "string" } },
        required: ["from"],
        additionalProperties: false,
    },
};

const watcherSource = (text: string) => `
import { map, timer } from "rxjs";
export default timer(0, 50).pipe(map(() => ({ from: "${text}" })));`;

/** A daemon with its own saved state, driven over its real routes. */
function daemon(stateDir: string, renderChecker?: RenderChecker, connect = registerRead) {
    const gate = new WycoGate({ store: new DiskAppStore(stateDir) });
    connect(gate.registry);
    gate.hydrateFromStore();

    const auth = new DaemonAuth();
    const supervisor = new WorkerSupervisor(gate);
    const app = createDaemonApp(gate, supervisor, { auth, renderChecker });

    const call = async (method: string, route: string, token: string, body?: object) => {
        const res = await app.request(route, {
            method,
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
            body: body && JSON.stringify(body),
        });
        const text = await res.text();
        return { status: res.status, text, json: () => JSON.parse(text) };
    };

    const asShell = async (method: string, route: string) =>
        app.request(route, { method, headers: { Authorization: `Bearer ${auth.shellToken}` } });

    const plan = async (next: ApplicationManifest) => {
        assert.equal((await call("POST", "/apps/plan", auth.agentToken, next)).status, 200);
    };
    const submit = (sources: object) =>
        call("POST", `/apps/${APP_ID}/source`, auth.agentToken, sources);
    const summary = async () => (await call("GET", "/apps", auth.shellToken)).json().apps[0];
    const approve = async () => {
        const { approval_digest: digest } = await summary();
        return call("POST", `/apps/${APP_ID}/approve`, auth.shellToken, { digest });
    };

    const decline = async () => {
        const { approval_digest: digest } = await summary();
        return call("POST", `/apps/${APP_ID}/decline`, auth.shellToken, { digest });
    };
    const revisions = async () =>
        (await call("GET", `/apps/${APP_ID}/revisions`, auth.shellToken)).json().revisions;
    const asAgent = (method: string, route: string, body?: object) =>
        call(method, route, auth.agentToken, body);
    const asUser = (method: string, route: string, body?: object) =>
        call(method, route, auth.shellToken, body);

    /** Which text the served view holds. Bundles are too long to print in a failed assertion. */
    const servedView = async () => {
        const { text } = await call("GET", `/apps/${APP_ID}/view-bundle`, auth.shellToken);
        return ["ONE", "TWO", "THREE"].filter((name) => text.includes(`REVISION_${name}`));
    };
    const start = () => call("POST", `/apps/${APP_ID}/start`, auth.shellToken);

    return { gate, supervisor, plan, submit, summary, approve, decline, revisions, asAgent, asUser, asShell, servedView, start };
}

async function approvedDaemon(
    stateDir: string,
    first: ApplicationManifest,
    sources: object,
    renderChecker?: RenderChecker,
) {
    const running = daemon(stateDir, renderChecker);
    await running.plan(first);
    assert.equal((await running.submit(sources)).json().update, "awaiting_approval");
    assert.equal((await running.approve()).status, 200);
    return running;
}

async function waitFor(check: () => boolean | Promise<boolean>): Promise<void> {
    const deadline = Date.now() + 8000;
    while (!(await check())) {
        assert.ok(Date.now() < deadline, "Timed out");
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
}

describe("Updating a running app (M7)", () => {
    const ONE = { view: viewSource("REVISION_ONE") };

    it("keeps serving the approved view until a wider update is approved", async (t) => {
        const { stateDir } = tempStore(t);
        const { plan, submit, summary, approve, servedView } = await approvedDaemon(stateDir, manifest("1.0.0"), ONE);

        await plan({ ...manifest("2.0.0"), capabilities: [READ] });
        assert.equal((await summary()).requires_reapproval, false);

        const update = (await submit({ view: viewSource("REVISION_TWO") })).json();
        assert.equal(update.update, "awaiting_approval");
        assert.deepEqual(await servedView(), ["ONE"]);

        const waiting = await summary();
        assert.equal(waiting.lifecycle, "approved");
        assert.equal(waiting.manifest.version, "2.0.0");
        assert.equal(waiting.approved_manifest.version, "1.0.0");

        assert.equal((await approve()).status, 200);
        assert.deepEqual(await servedView(), ["TWO"]);
        assert.equal((await approve()).status, 409);
    });

    it("applies an update that needs no more access at once, manifest included", async (t) => {
        const { stateDir } = tempStore(t);
        const first = { ...manifest("1.0.0"), capabilities: [READ] };
        const { gate, plan, submit, servedView } = await approvedDaemon(stateDir, first, ONE);

        await plan(manifest("1.1.0"));
        assert.equal((await submit({ view: viewSource("REVISION_TWO") })).json().update, "active");

        assert.deepEqual(await servedView(), ["TWO"]);
        assert.deepEqual(gate.getApp(APP_ID)?.active?.manifest.capabilities, []);
        assert.equal(gate.audit.list().at(-1)?.action, `activate_revision:${APP_ID}`);
    });

    it("keeps both the active and the waiting revision across a restart", async (t) => {
        const { stateDir } = tempStore(t);
        const before = await approvedDaemon(stateDir, manifest("1.0.0"), ONE);
        await before.plan({ ...manifest("2.0.0"), capabilities: [READ] });
        await before.submit({ view: viewSource("REVISION_TWO") });

        const after = daemon(stateDir);
        assert.deepEqual(await after.servedView(), ["ONE"]);
        assert.deepEqual((await after.summary()).escalation_reasons, ['Added new capability "notes.list"']);

        assert.equal((await after.approve()).status, 200);
        assert.deepEqual(await daemon(stateDir).servedView(), ["TWO"]);
    });

    it("tells the shell at once when an app changes, and which view is in use", async (t) => {
        const { stateDir } = tempStore(t);
        const { asShell, submit, summary } = await approvedDaemon(stateDir, manifest("1.0.0"), ONE);
        const served = async () =>
            (await asShell("GET", `/apps/${APP_ID}/view-bundle`)).headers.get("X-Wyco-View-Key");
        const before = await served();
        assert.equal((await summary()).view_key, before);

        const events = (await asShell("GET", "/events/sse")).body!.getReader();
        t.after(() => events.cancel());
        const nextEvent = async () => new TextDecoder().decode((await events.read()).value);
        assert.match(await nextEvent(), /event: apps/);

        await submit({ view: viewSource("REVISION_TWO") });
        assert.match(await nextEvent(), /event: apps/);
        assert.equal((await summary()).view_key, await served());
        assert.notEqual(await served(), before);
    });

    it("leaves the running view alone when an update does not compile", async (t) => {
        const { stateDir } = tempStore(t);
        const { submit, summary, servedView } = await approvedDaemon(stateDir, manifest("1.0.0"), ONE);

        assert.equal((await submit({ view: "export default function View() { return missing; }" })).status, 400);
        assert.deepEqual(await servedView(), ["ONE"]);
        assert.equal((await summary()).requires_reapproval, false);
    });

    it("waits for every part of an app, sent one by one or at the same time", async (t) => {
        const withWatcher = manifest("1.0.0", { watcher: EMITTING_WATCHER });

        const oneByOne = daemon(tempStore(t).stateDir);
        await oneByOne.plan(withWatcher);
        const half = (await oneByOne.submit({ watcher: watcherSource("one") })).json();
        assert.equal(half.update, "unfinished");
        assert.deepEqual(Object.keys(half.unfinished), ["view"]);
        assert.equal((await oneByOne.summary()).requires_reapproval, false);
        assert.equal((await oneByOne.approve()).status, 409);
        assert.equal((await oneByOne.submit(ONE)).json().update, "awaiting_approval");

        const together = daemon(tempStore(t).stateDir);
        await together.plan(withWatcher);
        await Promise.all([together.submit(ONE), together.submit({ watcher: watcherSource("one") })]);
        assert.equal((await together.summary()).requires_reapproval, true);
    });

    it("checks props against the running view, not a waiting one", async (t) => {
        const { stateDir } = tempStore(t);
        const withProps = (version: string, name: string, extra: object = {}) => {
            const next = manifest(version);
            next.components.view!.props_schema = {
                type: "object",
                properties: { [name]: { type: "string" } },
                additionalProperties: false,
            };
            return { ...next, ...extra };
        };
        const { gate, plan, submit } = await approvedDaemon(stateDir, withProps("1.0.0", "before"), ONE);
        await plan(withProps("2.0.0", "after", { capabilities: [READ] }));
        await submit(ONE);

        const update = (props: object) =>
            gate.updateAppProps({ appId: APP_ID, props: { ...props }, by: USER }).status;
        assert.equal(update({ after: "x" }), "error");
        assert.equal(update({ before: "x" }), "ok");
    });

    it("does not run an app whose active revision was changed on disk", async (t) => {
        const { stateDir, appDir } = tempStore(t);
        const { gate } = await approvedDaemon(stateDir, manifest("1.0.0"), ONE);
        const revisionId = gate.getApp(APP_ID)!.active!.id;
        fs.writeFileSync(path.join(appDir, "revisions", revisionId, "view.component.json"), "{}");

        t.mock.method(console, "error", () => {});
        assert.equal(daemon(stateDir).gate.getApp(APP_ID), undefined);
    });

    it("restarts a running program only when an update changes it", async (t) => {
        const { stateDir } = tempStore(t);
        const { supervisor, submit, start } = await approvedDaemon(
            stateDir,
            manifest("1.0.0", { watcher: EMITTING_WATCHER }),
            { ...ONE, watcher: watcherSource("one") },
        );
        t.after(() => supervisor.shutdown());
        const received = () =>
            supervisor.getRecentEmissions(APP_ID).map((e) => (e.value as { from: string }).from);

        assert.equal((await start()).status, 200);
        await waitFor(() => received().includes("one"));

        assert.equal((await submit({ view: viewSource("REVISION_TWO") })).json().update, "active");
        assert.ok(received().includes("one"));

        assert.equal((await submit({ watcher: watcherSource("two") })).json().update, "active");
        await waitFor(() => received().includes("two"));
        assert.ok(!received().includes("one"));
        assert.equal(supervisor.isRunning(APP_ID), true);
    });
});

describe("Apps with no record of what they were allowed (M7.5)", () => {
    const ONE = { view: viewSource("REVISION_ONE") };
    const reading = { ...manifest("1.0.0"), capabilities: [READ] };
    const environments = (stateDir: string) => path.join(stateDir, "environments");
    const nothing = () => {};

    /** Saves an approved app as wyco did before it kept such records. */
    function saveWithoutRecord(stateDir: string): void {
        new DiskAppStore(stateDir).saveApp(
            savedApp({ plannedManifest: reading, frozenManifest: reading, sources: ONE }),
        );
        const store = new RevisionStore(stateDir);
        const files = { view: { source: ONE.view, bundle: "old code" } };
        const { id } = store.propose(APP_ID, { parentId: null, manifest: reading, files });
        store.activate(APP_ID, id, "user");
    }

    const saved: Record<string, (stateDir: string) => void> = {
        "an update from before they were kept": saveWithoutRecord,
        "an app from before there were updates": (stateDir) =>
            new DiskAppStore(stateDir).saveApp(savedApp({ sources: ONE })),
    };
    for (const [name, save] of Object.entries(saved)) {
        it(`builds ${name} again, and runs it only once the user allows that`, async (t) => {
            t.mock.method(console, "error", nothing);
            const { stateDir } = tempStore(t);
            save(stateDir);

            const { summary, servedView, approve, asAgent } = daemon(stateDir);
            const first = await summary();
            assert.deepEqual([first.frozen, first.approval_lost, first.approved_manifest], [false, true, null]);
            assert.deepEqual(await servedView(), []);
            assert.equal((await asAgent("POST", `/apps/${APP_ID}/open`)).status, 403);

            await waitFor(async () => (await summary()).requires_reapproval);
            assert.deepEqual(await servedView(), []);
            assert.equal((await approve()).status, 200);
            assert.deepEqual(await servedView(), ["ONE"]);

            const restarted = daemon(stateDir);
            assert.equal((await restarted.summary()).approval_lost, false);
            assert.deepEqual(await restarted.servedView(), ["ONE"]);
        });
    }

    it("does not ask again once the user said no", async (t) => {
        t.mock.method(console, "error", nothing);
        const { stateDir } = tempStore(t);
        saveWithoutRecord(stateDir);
        const { summary, decline } = daemon(stateDir);
        await waitFor(async () => (await summary()).requires_reapproval);
        assert.equal((await decline()).status, 200);

        const { gate, summary: later, plan, submit, approve } = daemon(stateDir);
        await new SubmissionQueue(gate).prepareLost(APP_ID);
        assert.equal(gate.getApp(APP_ID)!.waiting, null);
        assert.equal((await later()).last_update_declined, true);

        // An agent can still send something else
        await plan(manifest("2.0.0"));
        assert.equal((await submit(ONE)).json().update, "awaiting_approval");
        assert.equal((await approve()).status, 200);
    });

    it("waits for a source that is not connected", async (t) => {
        const logged = t.mock.method(console, "error", nothing);
        const { stateDir } = tempStore(t);
        saveWithoutRecord(stateDir);

        const { summary, asAgent } = daemon(stateDir, undefined, nothing);
        await waitFor(() => logged.mock.calls.some(({ arguments: [line] }) => /could not prepare/.test(line)));
        assert.equal((await summary()).requires_reapproval, false);
        assert.match((await asAgent("POST", `/apps/${APP_ID}/open`)).json().message, /no longer has a record/);

        const connected = daemon(stateDir);
        await waitFor(async () => (await connected.summary()).requires_reapproval);
    });

    it("brings a lost record back if the source still says the same, and asks if not", async (t) => {
        t.mock.method(console, "error", nothing);
        const { stateDir } = tempStore(t);
        await approvedDaemon(stateDir, reading, ONE);
        fs.rmSync(environments(stateDir), { recursive: true });

        const same = daemon(stateDir);
        assert.deepEqual(await same.servedView(), ["ONE"]);
        assert.equal(fs.readdirSync(environments(stateDir)).length, 1);

        const [file] = fs.readdirSync(environments(stateDir));
        fs.writeFileSync(path.join(environments(stateDir), file), "{}");
        const changed = daemon(stateDir, undefined, (registry) => {
            registerRead(registry);
            const { descriptor } = registry.get(READ.id)!;
            registry.register({ ...descriptor, labels: [] }, async () => []);
        });
        assert.deepEqual(await changed.servedView(), []);
        await waitFor(async () => (await changed.summary()).requires_reapproval);
        assert.equal((await changed.summary()).approved_manifest, null);
    });
});

describe("Saying who decided on an update (M7)", () => {
    const ONE = { view: viewSource("REVISION_ONE") };
    const TWO = { view: viewSource("REVISION_TWO") };
    const wider = { ...manifest("2.0.0"), capabilities: [READ] };

    /** The latest record: what happened, who decided, and who had asked for it. */
    const latest = (gate: WycoGate) => {
        const { action, actor, actor_id, requested_by } = gate.audit.list().at(-1)!;
        return { action, by: { actor, actor_id }, requested_by };
    };

    it("names the user who allowed it and the agent who sent it, also after a restart", async (t) => {
        const { stateDir } = tempStore(t);
        const before = daemon(stateDir);
        await before.plan(manifest("1.0.0"));
        await before.submit({ ...ONE, session_id: "claude" });

        const { gate, approve } = daemon(stateDir);
        assert.equal((await approve()).status, 200);
        assert.deepEqual(latest(gate), {
            action: "approve_manifest",
            by: USER,
            requested_by: { actor: "agent", actor_id: "claude" },
        });
    });

    it("names wyco's own rules when nobody was asked, and the user when they declined", async (t) => {
        const { stateDir } = tempStore(t);
        const { gate, plan, submit, decline } = await approvedDaemon(stateDir, manifest("1.0.0"), ONE);
        const requested_by = { actor: "agent", actor_id: "claude" };

        assert.equal((await submit({ ...TWO, session_id: "claude" })).json().update, "active");
        assert.deepEqual(latest(gate), { action: `activate_revision:${APP_ID}`, by: POLICY, requested_by });

        await plan(wider);
        await submit({ ...TWO, session_id: "claude" });
        await decline();
        assert.deepEqual(latest(gate), { action: "decline_update", by: USER, requested_by });
    });

    it("tells the user's changes from an agent's, whatever the agent calls itself", async (t) => {
        const { stateDir } = tempStore(t);
        const { gate, asAgent, asUser } = await approvedDaemon(stateDir, manifest("1.0.0"), ONE);
        const route = `/apps/${APP_ID}/open`;
        const action = `update_props:${APP_ID}`;

        await asUser("POST", route, { props: {}, session_id: "claude" });
        assert.deepEqual(latest(gate), { action, by: USER, requested_by: undefined });

        await asAgent("POST", route, { props: {}, session_id: "user" });
        assert.deepEqual(latest(gate), { action, by: { actor: "agent", actor_id: "user" }, requested_by: undefined });
    });

    it("accepts an update from an agent whose name cannot be used", async (t) => {
        const { stateDir } = tempStore(t);
        const { gate, submit } = await approvedDaemon(stateDir, manifest("1.0.0"), ONE);

        for (const session_id of [5, "", "x".repeat(201)]) {
            assert.equal((await submit({ ...TWO, props: {}, session_id })).status, 200);
            assert.equal(gate.audit.list().at(-1)!.actor_id, "agent");
        }
        assert.ok(daemon(stateDir).gate.getApp(APP_ID)?.active);
    });
});

describe("Declining and listing updates (M7)", () => {
    const ONE = { view: viewSource("REVISION_ONE") };
    const TWO = { view: viewSource("REVISION_TWO") };
    const wider = (version: string) => ({ ...manifest(version), capabilities: [READ] });

    it("declines an update, keeps the app as it was, and remembers after a restart", async (t) => {
        const { stateDir } = tempStore(t);
        const { gate, plan, submit, summary, decline, approve, asAgent, servedView } =
            await approvedDaemon(stateDir, manifest("1.0.0"), ONE);
        await plan(wider("2.0.0"));
        await submit(TWO);

        assert.equal((await decline()).status, 200);
        assert.deepEqual(await servedView(), ["ONE"]);
        assert.equal((await summary()).requires_reapproval, false);
        assert.equal((await summary()).lifecycle, "approved");
        assert.equal((await decline()).status, 409);
        assert.equal((await approve()).status, 409);

        const logged = gate.audit.list().at(-1)!;
        assert.equal(logged.action, "decline_update");
        assert.equal(logged.outcome, "denied");

        const [listed] = (await asAgent("GET", "/apps")).json().apps;
        assert.equal(listed.last_update_declined, true);
        assert.equal((await daemon(stateDir).summary()).last_update_declined, true);
    });

    it("lets the agent send a small fix after a declined update without asking for it again", async (t) => {
        const { stateDir } = tempStore(t);
        const { plan, submit, summary, decline, servedView } =
            await approvedDaemon(stateDir, manifest("1.0.0"), ONE);
        await plan(wider("2.0.0"));
        await submit(TWO);
        await decline();

        assert.equal((await submit({ view: viewSource("REVISION_THREE") })).json().update, "active");
        assert.deepEqual(await servedView(), ["THREE"]);
        assert.equal((await summary()).last_update_declined, false);
    });

    it("keeps a newer plan when an older update is declined", async (t) => {
        const { stateDir } = tempStore(t);
        const { gate, plan, submit, decline } = await approvedDaemon(stateDir, manifest("1.0.0"), ONE);
        await plan(wider("2.0.0"));
        await submit(TWO);
        await plan(wider("3.0.0"));
        await decline();

        assert.equal(gate.getApp(APP_ID)?.plannedManifest.version, "3.0.0");
        assert.equal(gate.getApp(APP_ID)?.sources.view, TWO.view);
    });

    it("tells the agent why a new app cannot open: unfinished, waiting or declined", async (t) => {
        const { plan, submit, decline, approve, asAgent } = daemon(tempStore(t).stateDir);
        const open = async () => {
            const res = await asAgent("POST", `/apps/${APP_ID}/open`, {});
            assert.equal(res.status, 403);
            return res.json().status;
        };

        await plan(manifest("1.0.0"));
        assert.equal(await open(), "unfinished");
        await submit(ONE);
        assert.equal(await open(), "awaiting_approval");
        await decline();
        assert.equal(await open(), "declined");

        assert.equal((await submit(TWO)).json().update, "awaiting_approval");
        assert.equal((await approve()).status, 200);
        assert.equal((await asAgent("POST", `/apps/${APP_ID}/open`, {})).status, 200);
    });

    it("only lets the shell decline or read the list, and only what it was shown", async (t) => {
        const { stateDir } = tempStore(t);
        const { gate, plan, submit, asAgent } = await approvedDaemon(stateDir, manifest("1.0.0"), ONE);
        await plan(wider("2.0.0"));
        await submit(TWO);
        const seen = gate.approvalDigest(gate.getApp(APP_ID)!);
        await submit(ONE);

        assert.equal((await asAgent("POST", `/apps/${APP_ID}/decline`, { digest: seen })).status, 403);
        assert.equal((await asAgent("GET", `/apps/${APP_ID}/revisions`)).status, 403);
        assert.throws(() => gate.declineUpdate(APP_ID, seen), /changed since it was displayed/);
        assert.ok(gate.getApp(APP_ID)?.waiting);
    });

    it("lists what each update changed and what became of it", async (t) => {
        const { stateDir, appDir } = tempStore(t);
        const { plan, submit, decline, approve, revisions } =
            await approvedDaemon(stateDir, manifest("1.0.0"), ONE);
        await submit(TWO);
        await plan(wider("2.0.0"));
        await submit(TWO);
        await submit(ONE);
        await decline();
        await plan(wider("2.1.0"));
        await submit(TWO);
        await approve();
        await plan(manifest("3.0.0"));
        await submit(TWO);

        const listed = await revisions();
        const facts = listed.map((r: any) => [r.number, r.version, r.status, r.decision?.by ?? null]);
        assert.deepEqual(facts, [
            [6, "3.0.0", "active", "policy"],
            [5, "2.1.0", "previous", "user"],
            [4, "2.0.0", "declined", "user"],
            [3, "2.0.0", "replaced", null],
            [2, "1.0.0", "previous", "policy"],
            [1, "1.0.0", "previous", "user"],
        ]);

        const asks = ['Added new capability "notes.list"'];
        assert.deepEqual(listed.map((r: any) => r.changes), [
            { reasons: [], removed: ["notes.list"], components: [] },
            { reasons: asks, removed: [], components: [] },
            { reasons: asks, removed: [], components: ["view"] },
            { reasons: asks, removed: [], components: [] },
            { reasons: [], removed: [], components: ["view"] },
            null,
        ]);

        // A damaged old revision is shown as such, and does not hide the rest
        fs.writeFileSync(path.join(appDir, "revisions", listed[4].id, "manifest.json"), "{}");
        const after = await revisions();
        assert.equal(after.length, 6);
        assert.equal(after[4].version, null);
        assert.equal(after[3].changes, null);
    });

    it("records whether the view was checked, also when only the program changes", async (t) => {
        const statuses = ["ok", "not_checked"] as const;
        for (const status of statuses) {
            const checker = new RenderChecker();
            t.mock.method(checker, "check", async () => ({ status }));

            const { stateDir } = tempStore(t);
            const { submit, summary } = await approvedDaemon(
                stateDir,
                manifest("1.0.0", { watcher: EMITTING_WATCHER }),
                { ...ONE, watcher: watcherSource("one") },
                checker,
            );
            await submit({ watcher: watcherSource("two") });
            assert.equal((await summary()).view_check, status);

            // After a restart, only the revision itself still knows
            const later = daemon(stateDir, checker);
            await later.submit({ watcher: watcherSource("three") });
            assert.deepEqual((await later.revisions()).map((r: any) => r.view_check), [status, status, status]);
        }
    });
});

describe("Refusing a broken view (M7)", { skip: !findBrowser() && "Chrome is not installed" }, () => {
    const ONE = { view: viewSource("REVISION_ONE") };

    /** Shows something only for one value, which made-up data does not include. */
    const PICKY = `
import { useEffect, useState } from "react";
import { list } from "@wyco/notes";

export default function View() {
    const [notes, setNotes] = useState<string[]>([]);
    useEffect(() => {
        const sub = list({}).subscribe(setNotes);
        return () => sub.unsubscribe();
    }, []);
    return notes.includes("urgent") ? <p>REVISION_TWO</p> : null;
}`;

    async function checked(t: TestContext, first: ApplicationManifest) {
        const checker = new RenderChecker();
        t.after(() => checker.close());
        return approvedDaemon(tempStore(t).stateDir, first, ONE, checker);
    }

    it("keeps the active view and the draft when an update crashes or shows nothing", async (t) => {
        const { gate, submit, summary, servedView } = await checked(t, manifest("1.0.0"));

        const crash = await submit({
            view: `export default function View() { const a: any = null; return <p>{a.b.c}</p>; }`,
            props: { ignored: true },
        });
        assert.equal(crash.status, 400);
        assert.match(crash.json().diagnostics.view.join(), /Cannot read properties of null/);

        const blank = await submit({ view: `export default function View() { return null; }` });
        assert.equal(blank.status, 400);
        assert.match(blank.json().diagnostics.view.join(), /Nothing is visible/);

        assert.deepEqual(await servedView(), ["ONE"]);
        assert.equal((await summary()).requires_reapproval, false);
        assert.equal(gate.getApp(APP_ID)?.sources.view, ONE.view);
        assert.deepEqual(gate.getApp(APP_ID)?.props, {});

        assert.equal((await submit({ view: viewSource("REVISION_TWO") })).json().update, "active");
        assert.deepEqual(await servedView(), ["TWO"]);
    });

    it("does not put a broken update in place of one that is waiting", async (t) => {
        const { plan, submit, summary } = await checked(t, manifest("1.0.0"));
        await plan({ ...manifest("2.0.0"), capabilities: [READ] });
        await submit({ view: viewSource("REVISION_TWO") });
        const before = await summary();

        assert.equal((await submit({ view: `export default () => null;` })).status, 400);
        assert.equal((await summary()).approval_digest, before.approval_digest);
    });

    it("accepts a view that needs particular values once the agent supplies them", async (t) => {
        const first = { ...manifest("1.0.0"), capabilities: [READ] };
        const { submit } = await checked(t, first);

        const refused = await submit({ view: PICKY });
        assert.equal(refused.status, 400);
        assert.match(refused.json().diagnostics.view.join(), /sample_data/);

        const accepted = await submit({ view: PICKY, sample_data: { [READ.id]: ["urgent"] } });
        assert.equal(accepted.json().update, "active", accepted.text);
    });
});

describe("What counts as wider access (M7)", () => {
    function reasonsFor(previous: ApplicationManifest, next: ApplicationManifest): string[] {
        const { registry } = new WycoGate();
        registerRead(registry);
        const [before, after] = [previous, next].map((version) => {
            const access = resolveEnvironments(version, registry);
            return { manifest: version, access: approvedAccess({ manifest: version, access }, registry) };
        });
        return diffManifestEscalation(before, after);
    }

    it("asks before an update drops a confirmation", () => {
        const previous = { ...manifest("1.0.0"), capabilities: [{ ...READ, confirm: "per_invocation" as const }] };
        const next = { ...manifest("1.1.0"), capabilities: [READ] };
        assert.equal(reasonsFor(previous, next).length, 1);
        assert.deepEqual(reasonsFor(next, previous), []);
    });

    it("asks before an update gives a view another stream", () => {
        const previous = manifest("1.0.0", { watcher: WATCHER });
        const next = manifest("1.1.0", { watcher: WATCHER });
        next.components.view!.allowed_streams = ["watcher"];
        assert.equal(reasonsFor(previous, next).length, 1);
        assert.deepEqual(reasonsFor(next, previous), []);
    });

    it("asks before an update adds a program, but not when it removes one", () => {
        const without = manifest("1.0.0");
        const withWatcher = manifest("1.1.0", { watcher: WATCHER });
        assert.deepEqual(reasonsFor(without, withWatcher), ['Added "watcher" component']);
        assert.deepEqual(reasonsFor(withWatcher, without), []);
    });
});
