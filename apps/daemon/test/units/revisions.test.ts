import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { UnitManifest } from "@wyco/core";
import {
    CapabilityRegistry,
    DaemonAuth,
    DiskUnitStore,
    POLICY,
    RenderChecker,
    RevisionError,
    RevisionStore,
    SubmissionQueue,
    USER,
    WorkerSupervisor,
    WycoGate,
    approvedAccess,
    createDaemonApp,
    escalationReasons,
    findBrowser,
    type RevisionErrorCode,
} from "../../dist/exports.js";
import { environmentOf, program, view, type Uses } from "../helpers.ts";

const ENVIRONMENT = `env_${"0".repeat(64)}`;

/** An update as the gate hands it over. */
const proposal = (parentId: string | null, text: string) => ({
    parentId,
    manifest: view({}, { purpose: text }),
    code: { source: `source of ${text}`, bundle: `bundle of ${text}` },
    environment: ENVIRONMENT,
});

function tempStore(t: TestContext) {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-revisions-"));
    t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
    return { stateDir, store: new RevisionStore(stateDir), unitDir: path.join(stateDir, "units", "probe") };
}

function throwsCode(code: RevisionErrorCode, run: () => unknown): void {
    assert.throws(run, (err: unknown) => err instanceof RevisionError && err.code === code);
}

describe("Revision store (M7)", () => {
    it("keeps the active revision until an update is activated, and survives a restart", (t) => {
        const { stateDir, store } = tempStore(t);
        const first = store.propose("probe", proposal(null, "one"));
        assert.equal(store.active("probe"), null);
        store.activate("probe", first.id, "user");

        const second = store.propose("probe", proposal(first.id, "two"));
        assert.equal(store.active("probe")?.id, first.id);
        assert.deepEqual(new RevisionStore(stateDir).waiting("probe"), second);

        store.activate("probe", second.id, "user");
        assert.equal(store.waiting("probe"), null);
        const reopened = new RevisionStore(stateDir);
        assert.deepEqual(reopened.active("probe"), second);
        assert.deepEqual(reopened.get("probe", first.id), first);
        assert.deepEqual(reopened.list("probe").map((r) => r.number), [2, 1]);
        assert.equal(first.installation_id, second.installation_id);
    });

    it("refuses an update made against a revision that is no longer active", (t) => {
        const { store } = tempStore(t);
        const first = store.propose("probe", proposal(null, "one"));
        store.activate("probe", first.id, "user");
        const second = store.propose("probe", proposal(first.id, "two"));
        store.activate("probe", second.id, "user");

        throwsCode("STALE_PARENT", () =>
            store.propose("probe", proposal(first.id, "late")),
        );
        assert.equal(store.active("probe")?.id, second.id);
        assert.equal(store.waiting("probe"), null);
    });

    it("lets a newer update replace the waiting one, so approving the old one fails", (t) => {
        const { store } = tempStore(t);
        const first = store.propose("probe", proposal(null, "one"));
        store.activate("probe", first.id, "user");

        const shown = store.propose("probe", proposal(first.id, "a"));
        const newer = store.propose("probe", proposal(first.id, "b"));

        throwsCode("NOT_WAITING", () => store.activate("probe", shown.id, "user"));
        throwsCode("NOT_WAITING", () => store.decline("probe", shown.id));
        assert.equal(store.active("probe")?.id, first.id);
        assert.equal(store.waiting("probe")?.id, newer.id);
    });

    it("declines an update for good, and leaves the active revision alone", (t) => {
        const { stateDir, store } = tempStore(t);
        const first = store.propose("probe", proposal(null, "one"));
        store.activate("probe", first.id, "user");
        const second = store.propose("probe", proposal(first.id, "two"));

        store.decline("probe", second.id);
        assert.equal(store.waiting("probe"), null);
        assert.equal(store.active("probe")?.id, first.id);
        throwsCode("NOT_WAITING", () => store.activate("probe", second.id, "user"));

        const third = store.propose("probe", proposal(first.id, "three"));
        store.activate("probe", third.id, "user");

        const listed = new RevisionStore(stateDir).list("probe");
        assert.deepEqual(listed.map((r) => [r.number, r.status]), [[3, "active"], [2, "declined"], [1, "previous"]]);
        assert.deepEqual(listed.map((r) => r.decision?.by), ["user", "user", "user"]);
    });

    it("refuses a revision whose files changed on disk, and keeps the active one", (t) => {
        const { store, unitDir } = tempStore(t);
        const first = store.propose("probe", proposal(null, "one"));
        store.activate("probe", first.id, "user");
        const second = store.propose("probe", proposal(first.id, "two"));

        const component = path.join(unitDir, "revisions", second.id, "code.json");
        fs.writeFileSync(component, JSON.stringify({ source: "source of two", bundle: "swapped" }));

        throwsCode("CORRUPT", () => store.activate("probe", second.id, "user"));
        assert.equal(store.active("probe")?.id, first.id);

        // A damaged update can still be cleared away
        store.decline("probe", second.id);
        assert.equal(store.waiting("probe"), null);
    });

    it("ignores interrupted writes", (t) => {
        const { store, unitDir } = tempStore(t);
        const first = store.propose("probe", proposal(null, "one"));
        store.activate("probe", first.id, "user");

        fs.mkdirSync(path.join(unitDir, "revisions", ".tmp-rev_unfinished"));
        fs.writeFileSync(path.join(unitDir, "installation.json.tmp"), "{ \"id\":");

        assert.equal(store.active("probe")?.id, first.id);
        assert.equal(store.list("probe").length, 1);
    });

    it("does not let an ID name another path", (t) => {
        const { store } = tempStore(t);
        store.propose("probe", proposal(null, "one"));

        throwsCode("NOT_FOUND", () => store.get("probe", "../revisions"));
    });
});

const READS: Uses = { "notes.list": {} };

function registerRead(registry: CapabilityRegistry): void {
    registry.register(
        {
            id: "notes.list",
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

const programSource = (text: string) => `
import { map, timer } from "rxjs";
export default () => timer(0, 50).pipe(map(() => ({ text: "${text}" })));`;

/** A daemon with its own saved state, driven over its real routes. */
function daemon(stateDir: string, renderChecker?: RenderChecker, connect = registerRead) {
    const gate = new WycoGate({ store: new DiskUnitStore(stateDir) });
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

    const plan = async (probe: UnitManifest) => {
        const { status, text } = await call("POST", "/units/plan", auth.agentToken, { units: { probe } });
        assert.equal(status, 200, text);
    };
    /** Sends code for the unit, with anything else that an agent may say about it. */
    const submit = async (source: string, more: object = {}, session_id?: unknown) => {
        const res = await call("POST", "/units/source", auth.agentToken, {
            units: { probe: { source, ...more } },
            session_id,
        });
        const { units, diagnostics } = res.json();
        return { status: res.status, ...units.probe, problems: diagnostics?.probe?.join("\n") };
    };
    const summary = async () => (await call("GET", "/units", auth.shellToken)).json().units[0];
    const isWaiting = async () => (await summary()).decided_with.length > 0;
    const approve = async () => {
        const { approval_digest: digest } = await summary();
        return call("POST", "/units/probe/approve", auth.shellToken, { digest });
    };

    const decline = async () => {
        const { approval_digest: digest } = await summary();
        return call("POST", "/units/probe/decline", auth.shellToken, { digest });
    };
    const revisions = async () =>
        (await call("GET", "/units/probe/revisions", auth.shellToken)).json().revisions;
    const asAgent = (method: string, route: string, body?: object) =>
        call(method, route, auth.agentToken, body);
    const asUser = (method: string, route: string, body?: object) =>
        call(method, route, auth.shellToken, body);

    /** Which text the served view holds. Bundles are too long to print in a failed assertion. */
    const servedView = async () => {
        const { text } = await call("GET", "/units/probe/view-bundle", auth.shellToken);
        return ["ONE", "TWO", "THREE"].filter((name) => text.includes(`REVISION_${name}`));
    };
    const start = () => call("POST", "/units/probe/start", auth.shellToken);

    return { gate, supervisor, plan, submit, summary, isWaiting, approve, decline, revisions, asAgent, asUser, asShell, servedView, start };
}

async function approvedDaemon(
    stateDir: string,
    first: UnitManifest,
    source: string,
    renderChecker?: RenderChecker,
) {
    const running = daemon(stateDir, renderChecker);
    await running.plan(first);
    assert.equal((await running.submit(source)).update, "awaiting_approval");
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
    const ONE = viewSource("REVISION_ONE");

    it("keeps serving the approved view until a wider update is approved", async (t) => {
        const { stateDir } = tempStore(t);
        const { plan, submit, summary, isWaiting, approve, servedView } = await approvedDaemon(
            stateDir,
            view(),
            ONE,
        );

        await plan(view(READS));
        assert.equal(await isWaiting(), false);

        assert.equal((await submit(viewSource("REVISION_TWO"))).update, "awaiting_approval");
        assert.deepEqual(await servedView(), ["ONE"]);

        const waiting = await summary();
        assert.equal(waiting.lifecycle, "approved");
        assert.equal(Object.keys(waiting.manifest.uses).length, 1);
        assert.deepEqual(waiting.approved_manifest.uses, {});

        assert.equal((await approve()).status, 200);
        assert.deepEqual(await servedView(), ["TWO"]);
        assert.equal((await approve()).status, 409);
    });

    it("applies an update that needs no more access at once, manifest included", async (t) => {
        const { stateDir } = tempStore(t);
        const first = view(READS);
        const { gate, plan, submit, servedView } = await approvedDaemon(stateDir, first, ONE);

        await plan(view());
        assert.equal((await submit(viewSource("REVISION_TWO"))).update, "active");

        assert.deepEqual(await servedView(), ["TWO"]);
        assert.deepEqual(gate.getUnit("probe")?.active?.manifest.uses, {});
        assert.equal(gate.audit.list().at(-1)?.action, `activate_revision:probe`);
    });

    it("keeps both the active and the waiting revision across a restart", async (t) => {
        const { stateDir } = tempStore(t);
        const before = await approvedDaemon(stateDir, view(), ONE);
        await before.plan(view(READS));
        await before.submit(viewSource("REVISION_TWO"));

        const after = daemon(stateDir);
        assert.deepEqual(await after.servedView(), ["ONE"]);
        assert.deepEqual((await after.summary()).escalation_reasons, ['Added new capability "notes.list"']);

        assert.equal((await after.approve()).status, 200);
        assert.deepEqual(await daemon(stateDir).servedView(), ["TWO"]);
    });

    it("tells the shell at once when a unit changes, and which view is in use", async (t) => {
        const { stateDir } = tempStore(t);
        const { asShell, submit, summary } = await approvedDaemon(stateDir, view(), ONE);
        const served = async () =>
            (await asShell("GET", "/units/probe/view-bundle")).headers.get("X-Wyco-View-Key");
        const before = await served();
        assert.equal((await summary()).view_key, before);

        const events = (await asShell("GET", "/events/sse")).body!.getReader();
        t.after(() => events.cancel());
        const nextEvent = async () => new TextDecoder().decode((await events.read()).value);
        assert.match(await nextEvent(), /event: units/);

        await submit(viewSource("REVISION_TWO"));
        assert.match(await nextEvent(), /event: units/);
        assert.equal((await summary()).view_key, await served());
        assert.notEqual(await served(), before);
    });

    it("leaves the running view alone when an update does not compile", async (t) => {
        const { stateDir } = tempStore(t);
        const { submit, isWaiting, servedView } = await approvedDaemon(stateDir, view(), ONE);

        assert.equal((await submit("export default function View() { return missing; }")).status, 400);
        assert.deepEqual(await servedView(), ["ONE"]);
        assert.equal(await isWaiting(), false);
    });

    it("checks input against the running view, not a waiting one", async (t) => {
        const { stateDir } = tempStore(t);
        const input = (name: string) => ({
            input: { type: "object", properties: { [name]: { type: "string" } }, additionalProperties: false },
        });
        const { gate, plan, submit } = await approvedDaemon(stateDir, view({}, input("before")), ONE);
        await plan(view(READS, input("after")));
        await submit(ONE);

        const update = (values: object) =>
            gate.updateInput({ unitId: "probe", input: { ...values }, by: USER }).status;
        assert.equal(update({ after: "x" }), "error");
        assert.equal(update({ before: "x" }), "ok");
    });

    it("does not run a unit whose active revision was changed on disk", async (t) => {
        const { stateDir, unitDir } = tempStore(t);
        const { gate } = await approvedDaemon(stateDir, view(), ONE);
        const revisionId = gate.getUnit("probe")!.active!.id;
        fs.writeFileSync(path.join(unitDir, "revisions", revisionId, "code.json"), "{}");

        t.mock.method(console, "error", () => {});
        assert.equal(daemon(stateDir).gate.getUnit("probe"), undefined);
    });

    it("restarts a running program only when an update changes it", async (t) => {
        const { stateDir } = tempStore(t);
        const { supervisor, plan, submit, start } = await approvedDaemon(stateDir, program(), programSource("one"));
        t.after(() => supervisor.shutdown());
        const received: string[] = [];
        supervisor.output$("probe").subscribe((value) => received.push((value as { text: string }).text));
        let restarts = -1;
        supervisor.programChanges$.subscribe(() => (restarts += supervisor.isRunning("probe") ? 1 : 0));

        assert.equal((await start()).status, 200);
        await waitFor(() => received.includes("one"));
        await plan(program({}, { purpose: "The same, said differently" }));
        assert.equal((await submit(programSource("one"))).update, "active");
        assert.equal((await submit(programSource("two"))).update, "active");
        await waitFor(() => received.includes("two"));
        assert.equal(received.lastIndexOf("one") < received.indexOf("two"), true);
        assert.equal(restarts, 1);
        assert.equal(supervisor.isRunning("probe"), true);
    });
});

describe("Units with no record of what they were allowed (M7.5)", () => {
    const ONE = viewSource("REVISION_ONE");
    const environments = (stateDir: string) => path.join(stateDir, "environments");
    const nothing = () => {};
    /** The source says something else than when the unit was allowed. */
    const changed = (registry: CapabilityRegistry) => {
        registerRead(registry);
        const { descriptor } = registry.get("notes.list")!;
        registry.register({ ...descriptor, labels: [] }, async () => []);
    };

    async function withoutRecord(t: TestContext): Promise<string> {
        t.mock.method(console, "error", nothing);
        const { stateDir } = tempStore(t);
        await approvedDaemon(stateDir, view(READS), ONE);
        fs.rmSync(environments(stateDir), { recursive: true });
        return stateDir;
    }

    it("are built again, and run only once the user allows that", async (t) => {
        const stateDir = await withoutRecord(t);
        const { summary, isWaiting, servedView, approve, asAgent } = daemon(stateDir, undefined, changed);
        const first = await summary();
        assert.deepEqual([first.approval_lost, first.approved_manifest], [true, null]);
        assert.deepEqual(await servedView(), []);
        assert.equal((await asAgent("POST", "/units/probe/open")).status, 403);

        await waitFor(isWaiting);
        assert.deepEqual(await servedView(), []);
        assert.equal((await approve()).status, 200);
        assert.deepEqual(await servedView(), ["ONE"]);

        const restarted = daemon(stateDir, undefined, changed);
        assert.equal((await restarted.summary()).approval_lost, false);
        assert.deepEqual(await restarted.servedView(), ["ONE"]);
    });

    it("do not ask again once the user said no", async (t) => {
        const stateDir = await withoutRecord(t);
        const { isWaiting, decline } = daemon(stateDir, undefined, changed);
        await waitFor(isWaiting);
        assert.equal((await decline()).status, 200);

        const { gate, summary, plan, submit, approve } = daemon(stateDir, undefined, changed);
        await new SubmissionQueue(gate).renewAll();
        assert.equal(gate.getUnit("probe")!.waiting, null);
        assert.equal((await summary()).last_update_declined, true);

        // An agent can still send something else
        await plan(view());
        assert.equal((await submit(ONE)).update, "awaiting_approval");
        assert.equal((await approve()).status, 200);
    });

    it("wait for a source that is not connected", async (t) => {
        const stateDir = await withoutRecord(t);
        const { gate, isWaiting, asAgent } = daemon(stateDir, undefined, nothing);
        await new SubmissionQueue(gate).renewAll();
        assert.equal(await isWaiting(), false);
        assert.match((await asAgent("POST", "/units/probe/open")).json().message, /no longer has a record/);
        await waitFor(daemon(stateDir, undefined, changed).isWaiting);
    });

    it("get it back if the source still says the same", async (t) => {
        const stateDir = await withoutRecord(t);
        assert.deepEqual(await daemon(stateDir).servedView(), ["ONE"]);
        const [file] = fs.readdirSync(environments(stateDir));

        fs.writeFileSync(path.join(environments(stateDir), file!), "{}");
        assert.deepEqual(await daemon(stateDir, undefined, changed).servedView(), []);
        assert.deepEqual(await daemon(stateDir).servedView(), ["ONE"]);
    });
});

describe("Saying who decided on an update (M7)", () => {
    const ONE = viewSource("REVISION_ONE");
    const TWO = viewSource("REVISION_TWO");
    const wider = view(READS);

    /** The latest record: what happened, who decided, and who had asked for it. */
    const latest = (gate: WycoGate) => {
        const { action, actor, actor_id, requested_by } = gate.audit.list().at(-1)!;
        return { action, by: { actor, actor_id }, requested_by };
    };

    it("names the user who allowed it and the agent who sent it, also after a restart", async (t) => {
        const { stateDir } = tempStore(t);
        const before = daemon(stateDir);
        await before.plan(view());
        await before.submit(ONE, {}, "claude");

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
        const { gate, plan, submit, decline } = await approvedDaemon(stateDir, view(), ONE);
        const requested_by = { actor: "agent", actor_id: "claude" };

        assert.equal((await submit(TWO, {}, "claude")).update, "active");
        assert.deepEqual(latest(gate), { action: `activate_revision:probe`, by: POLICY, requested_by });

        await plan(wider);
        await submit(TWO, {}, "claude");
        await decline();
        assert.deepEqual(latest(gate), { action: "decline_update", by: USER, requested_by });
    });

    it("tells the user's changes from an agent's, whatever the agent calls itself", async (t) => {
        const { stateDir } = tempStore(t);
        const { gate, asAgent, asUser } = await approvedDaemon(stateDir, view(), ONE);
        const route = "/units/probe/open";
        const action = "update_input:probe";

        await asUser("POST", route, { input: {}, session_id: "claude" });
        assert.deepEqual(latest(gate), { action, by: USER, requested_by: undefined });

        await asAgent("POST", route, { input: {}, session_id: "user" });
        assert.deepEqual(latest(gate), { action, by: { actor: "agent", actor_id: "user" }, requested_by: undefined });
    });

    it("accepts an update from an agent whose name cannot be used", async (t) => {
        const { stateDir } = tempStore(t);
        const { gate, submit } = await approvedDaemon(stateDir, view(), ONE);

        for (const session_id of [5, "", "x".repeat(201)]) {
            assert.equal((await submit(TWO, { input: {} }, session_id)).status, 200);
            assert.equal(gate.audit.list().at(-1)!.actor_id, "agent");
        }
        assert.ok(daemon(stateDir).gate.getUnit("probe")?.active);
    });
});

describe("Declining and listing updates (M7)", () => {
    const ONE = viewSource("REVISION_ONE");
    const TWO = viewSource("REVISION_TWO");
    const wider = (purpose: string) => view(READS, { purpose });

    it("declines an update, keeps the unit as it was, and remembers after a restart", async (t) => {
        const { stateDir } = tempStore(t);
        const { gate, plan, submit, summary, isWaiting, decline, approve, asAgent, servedView } =
            await approvedDaemon(stateDir, view(), ONE);
        await plan(wider("2.0"));
        await submit(TWO);

        assert.equal((await decline()).status, 200);
        assert.deepEqual(await servedView(), ["ONE"]);
        assert.equal(await isWaiting(), false);
        assert.equal((await summary()).lifecycle, "approved");
        assert.equal((await decline()).status, 409);
        assert.equal((await approve()).status, 409);

        const logged = gate.audit.list().at(-1)!;
        assert.equal(logged.action, "decline_update");
        assert.equal(logged.outcome, "denied");

        const [listed] = (await asAgent("GET", "/units")).json().units;
        assert.equal(listed.last_update_declined, true);
        assert.equal((await daemon(stateDir).summary()).last_update_declined, true);
    });

    it("lets the agent send a small fix after a declined update without asking for it again", async (t) => {
        const { stateDir } = tempStore(t);
        const { plan, submit, summary, decline, servedView } =
            await approvedDaemon(stateDir, view(), ONE);
        await plan(wider("2.0"));
        await submit(TWO);
        await decline();

        assert.equal((await submit(viewSource("REVISION_THREE"))).update, "active");
        assert.deepEqual(await servedView(), ["THREE"]);
        assert.equal((await summary()).last_update_declined, false);
    });

    it("keeps a newer plan when an older update is declined", async (t) => {
        const { stateDir } = tempStore(t);
        const { gate, plan, submit, decline } = await approvedDaemon(stateDir, view(), ONE);
        await plan(wider("2.0"));
        await submit(TWO);
        await plan(wider("3.0"));
        await decline();

        assert.equal(gate.getUnit("probe")?.plannedManifest.purpose, "3.0");
        assert.equal(gate.getUnit("probe")?.source, TWO);
    });

    it("tells the agent why a new unit cannot open: unfinished, waiting or declined", async (t) => {
        const { plan, submit, decline, approve, asAgent } = daemon(tempStore(t).stateDir);
        const open = async () => {
            const res = await asAgent("POST", "/units/probe/open", {});
            assert.equal(res.status, 403);
            return res.json().status;
        };

        await plan(view());
        assert.equal(await open(), "unfinished");
        await submit(ONE);
        assert.equal(await open(), "awaiting_approval");
        await decline();
        assert.equal(await open(), "declined");

        assert.equal((await submit(TWO)).update, "awaiting_approval");
        assert.equal((await approve()).status, 200);
        assert.equal((await asAgent("POST", "/units/probe/open", {})).status, 200);
    });

    it("only lets the shell decline or read the list, and only what it was shown", async (t) => {
        const { stateDir } = tempStore(t);
        const { gate, plan, submit, asAgent } = await approvedDaemon(stateDir, view(), ONE);
        await plan(wider("2.0"));
        await submit(TWO);
        const seen = gate.approvalDigest(gate.getUnit("probe")!);
        await submit(ONE);

        assert.equal((await asAgent("POST", "/units/probe/decline", { digest: seen })).status, 403);
        assert.equal((await asAgent("GET", "/units/probe/revisions")).status, 403);
        assert.throws(() => gate.declineUpdate("probe", seen), /changed since it was displayed/);
        assert.ok(gate.getUnit("probe")?.waiting);
    });

    it("lists what each update changed and what became of it", async (t) => {
        const { stateDir, unitDir } = tempStore(t);
        const { plan, submit, decline, approve, revisions } =
            await approvedDaemon(stateDir, view(), ONE);
        await submit(TWO);
        await plan(wider("2.0"));
        await submit(TWO);
        await submit(ONE);
        await decline();
        await plan(wider("2.1"));
        await submit(TWO);
        await approve();
        await plan(view());
        await submit(TWO);

        const listed = await revisions();
        const facts = listed.map((r: any) => [r.number, r.status, r.decision?.by ?? null]);
        assert.deepEqual(facts, [
            [6, "active", "policy"],
            [5, "previous", "user"],
            [4, "declined", "user"],
            [3, "replaced", null],
            [2, "previous", "policy"],
            [1, "previous", "user"],
        ]);

        const asks = ['Added new capability "notes.list"'];
        assert.deepEqual(listed.map((r: any) => r.changes), [
            { reasons: [], removed: ["notes.list"], code: false },
            { reasons: asks, removed: [], code: false },
            { reasons: asks, removed: [], code: true },
            { reasons: asks, removed: [], code: false },
            { reasons: [], removed: [], code: true },
            null,
        ]);

        // A damaged old revision is shown as such, and does not hide the rest
        fs.writeFileSync(path.join(unitDir, "revisions", listed[4].id, "manifest.json"), "{}");
        const after = await revisions();
        assert.equal(after.length, 6);
        assert.deepEqual(after.map((r: any) => r.is_damaged), [false, false, false, false, true, false]);
        assert.equal(after[3].changes, null);
    });

    it("records whether the view was checked, also after a restart", async (t) => {
        for (const status of ["ok", "not_checked"] as const) {
            const checker = new RenderChecker();
            t.mock.method(checker, "check", async () => ({ status }));
            const { stateDir } = tempStore(t);
            const { summary } = await approvedDaemon(stateDir, view(), ONE, checker);
            assert.equal((await summary()).view_check, status);
            assert.deepEqual((await daemon(stateDir).revisions()).map((r: any) => r.view_check), [status]);
        }
    });
});

describe("Refusing a broken view (M7)", { skip: !findBrowser() && "Chrome is not installed" }, () => {
    const ONE = viewSource("REVISION_ONE");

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

    async function checked(t: TestContext, first: UnitManifest) {
        const checker = new RenderChecker();
        t.after(() => checker.close());
        return approvedDaemon(tempStore(t).stateDir, first, ONE, checker);
    }

    it("keeps the active view and the draft when an update crashes or shows nothing", async (t) => {
        const { gate, submit, isWaiting, servedView } = await checked(t, view());

        const crash = await submit(
            `export default function View() { const a: any = null; return <p>{a.b.c}</p>; }`,
            { input: { ignored: true } },
        );
        assert.equal(crash.status, 400);
        assert.match(crash.problems, /Cannot read properties of null/);

        const blank = await submit(`export default function View() { return null; }`);
        assert.equal(blank.status, 400);
        assert.match(blank.problems, /Nothing is visible/);

        assert.deepEqual(await servedView(), ["ONE"]);
        assert.equal(await isWaiting(), false);
        assert.equal(gate.getUnit("probe")?.source, ONE);
        assert.deepEqual(gate.getUnit("probe")?.input, {});

        assert.equal((await submit(viewSource("REVISION_TWO"))).update, "active");
        assert.deepEqual(await servedView(), ["TWO"]);
    });

    it("does not put a broken update in place of one that is waiting", async (t) => {
        const { plan, submit, summary } = await checked(t, view());
        await plan(view(READS));
        await submit(viewSource("REVISION_TWO"));
        const before = await summary();

        assert.equal((await submit(`export default () => null;`)).status, 400);
        assert.equal((await summary()).approval_digest, before.approval_digest);
    });

    it("accepts a view that needs particular values once the agent supplies them", async (t) => {
        const { submit } = await checked(t, view(READS));

        const refused = await submit(PICKY);
        assert.equal(refused.status, 400);
        assert.match(refused.problems, /sample_data/);

        const accepted = await submit(PICKY, { sample_data: { "notes.list": ["urgent"] } });
        assert.equal(accepted.update, "active", accepted.problems);
    });
});

describe("What counts as wider access (M7)", () => {
    function reasonsFor(previous: UnitManifest, next: UnitManifest): string[] {
        const registry = new CapabilityRegistry();
        registerRead(registry);
        const [before, after] = [previous, next].map((manifest) => {
            const access = environmentOf(manifest, registry);
            return { manifest, access: approvedAccess({ manifest, access }, registry) };
        });
        return escalationReasons(before!, after!);
    }

    it("counts an update that drops a confirmation", () => {
        const asking = view({ "notes.list": { confirm: "per_invocation" } });
        assert.deepEqual(reasonsFor(asking, view(READS)), ['Asks you less often before using "notes.list"']);
        assert.deepEqual(reasonsFor(view(READS), asking), []);
    });

    it("counts running in another place, where the user may not notice what it does", () => {
        const [shown, hidden] = [view(), program({}, { output: undefined })];
        assert.match(reasonsFor(shown, hidden).join(), /Runs in the background now/);
        assert.match(reasonsFor(hidden, shown).join(), /Runs on the screen now/);
    });

    it("counts another output, but not to have one or none", () => {
        const other = program({}, { output: { shape: "stream", schema: { type: "number" } } });
        assert.match(reasonsFor(program(), other).join(), /Returns something else/);
        const none = program({}, { output: undefined });
        assert.deepEqual([reasonsFor(program(), none), reasonsFor(none, program())], [[], []]);
    });
});
