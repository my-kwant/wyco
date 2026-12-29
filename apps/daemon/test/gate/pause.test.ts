import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import {
    ApplicationManifestSchema,
    type ApplicationManifest,
    type CapabilityDescriptor,
    type CapabilityLabel,
} from "@wyco/core";
import { filter, firstValueFrom, lastValueFrom, Observable, toArray } from "rxjs";
import {
    CapabilityRegistry,
    DaemonAuth,
    DiskAppStore,
    ProgramRunner,
    RevisionError,
    SessionError,
    SubmissionQueue,
    WycoGate,
    createDaemonApp,
    parseWycoYaml,
    type WorkerSupervisor,
} from "../../dist/exports.js";
import { builtNow } from "../helpers.ts";

type Changes = Record<string, Partial<CapabilityDescriptor> | null>;

const CAPABILITIES: Record<string, Partial<CapabilityDescriptor>> = {
    "nas.shares": {
        output_schema: { type: "array", items: { type: "object", properties: { name: {}, owner: {} } } },
        tiers: { names: { fields: ["name"] }, full: { reduce: "full" } },
        tier_order: ["names", "full"],
    },
    "nas.fan": { effect: "mutating" },
    "nas.metrics": { shape: "stream" },
    "web.search": { labels: ["external"] },
};

const VIEW = "export default function View() { return <p>Shares</p>; }";
const PROGRAM = `
import { map, timer } from "rxjs";
export default timer(0, 50).pipe(map(() => ({})));`;

/** What a source says about each of its capabilities, or no longer says if that is null. */
function offerOf(source: string, changes: Changes, calls: string[] = []) {
    const entries = Object.entries({ ...CAPABILITIES, ...changes }).filter(([id]) => id.startsWith(`${source}.`));
    return entries.flatMap(([id, over]) => {
        if (!over) {
            return [];
        }
        const descriptor: CapabilityDescriptor = {
            id,
            server_id: source,
            description: `About ${id}`,
            shape: "request",
            labels: [],
            effect: "none",
            input_schema: { type: "object", properties: {} },
            output_schema: {},
            tiers: { full: { reduce: "full" } },
            tier_order: ["full"],
            attested: true,
            ...CAPABILITIES[id],
            ...over,
        };
        const invoker = (): Observable<unknown> | Promise<unknown> => {
            calls.push(id);
            // One that streams never ends by itself
            return descriptor.shape === "stream" ? new Observable((s) => s.next(1)) : Promise.resolve([{ name: "media" }]);
        };
        return [{ descriptor, declared: descriptor, invoker }];
    });
}

interface AppOptions {
    id?: string;
    uses?: string[];
    programUses?: string[];
    version?: string;
}

function manifestOf({ id = "app", uses = ["nas.shares", "web.search"], programUses, version = "1.0.0" }: AppOptions = {}) {
    const ids = [...new Set([...uses, ...(programUses ?? [])])];
    return ApplicationManifestSchema.parse({
        id,
        name: id,
        version,
        purpose: "Try out a source that changes",
        capabilities: ids.map((capability) => ({
            id: capability,
            tier: capability === "nas.shares" ? "names" : "full",
            used_by: [
                ...(uses.includes(capability) ? ["view"] : []),
                ...(programUses?.includes(capability) ? ["watcher"] : []),
            ],
        })),
        components: {
            view: { props_schema: { type: "object", properties: { title: { type: "string" } } } },
            ...(programUses ? { watcher: { output_schema: { type: "object", additionalProperties: false } } } : {}),
        },
    });
}

function setup(t: TestContext) {
    t.mock.method(console, "error", () => {});
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-pause-"));
    t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
    return { stateDir, ...start(stateDir) };
}

function start(stateDir: string, changes: Changes = {}, yaml = "", sources = ["nas", "web"]) {
    const calls: string[] = [];
    const gate = new WycoGate({ store: new DiskAppStore(stateDir) });
    gate.registry.loadConfig(parseWycoYaml(yaml));
    for (const source of sources) {
        gate.registry.connect(source, offerOf(source, changes, calls));
    }
    gate.hydrateFromStore();
    const queue = new SubmissionQueue(gate);
    const slotOf = (id = "app") => gate.getApp(id)!.slot;

    const submit = (manifest: ApplicationManifest, view = VIEW) => {
        gate.planApp(manifest);
        const watcher = manifest.components.watcher && PROGRAM;
        return queue.submit(manifest.id, { actor: "agent", actor_id: "codex" }, { view, watcher });
    };
    return {
        gate,
        calls,
        queue,
        slotOf,
        submit,
        install: async (options?: AppOptions) => {
            const manifest = manifestOf(options);
            await submit(manifest);
            gate.approveApp(manifest.id);
            return slotOf(manifest.id);
        },
        /** What the source says from now on, after it was started again. */
        restart: (source: string, says: Changes = {}) => gate.registry.replace(source, offerOf(source, says, calls)),
        open: (id = "app") => gate.openSession(id, "view").id,
        call: (sessionId: string, capabilityId = "nas.shares", confirmationId?: string) =>
            gate.invokeAsApp({ sessionId, capabilityId, input: {}, confirmationId }),
    };
}

const isPaused = (err: unknown) => err instanceof SessionError && err.code === "PAUSED";
const PRIVATE: Changes = { "nas.shares": { labels: ["sensitive"] } };
const NOW_PRIVATE = '"nas.shares" now counts as returning private data';

describe("Pausing an app when a source changes (M7.5)", () => {
    const pausing: Record<string, [Changes, string]> = {
        "a label more": [PRIVATE, NOW_PRIVATE],
        "a stricter effect": [
            { "nas.fan": { effect: "destructive" } },
            'The effect of "nas.fan" is "destructive" now, and was "mutating"',
        ],
        "another shape": [{ "nas.shares": { shape: "stream" } }, '"nas.shares" is a "stream" now, and was a "request"'],
        "a capability that is gone": [{ "nas.fan": null }, '"nas" no longer offers "nas.fan"'],
        "all of them gone": [
            { "nas.fan": null, "nas.shares": null, "nas.metrics": null },
            '"nas" no longer offers "nas.fan"; "nas" no longer offers "nas.shares"',
        ],
    };
    for (const [name, [changes, reason]] of Object.entries(pausing)) {
        it(`does so for ${name}, while it runs and at the next start`, async (t) => {
            const { stateDir, install, restart, open, call, slotOf } = setup(t);
            await install({ uses: ["nas.fan", "nas.shares"] });
            const session = open();
            restart("nas", changes);

            assert.equal(slotOf().pausedBy.join("; "), reason);
            assert.equal((await call(session)).code, "SESSION_ENDED");
            assert.throws(() => open(), isPaused);

            const later = start(stateDir, changes);
            assert.equal(later.slotOf().pausedBy.join("; "), reason);
            assert.throws(() => later.open(), isPaused);
        });
    }

    const harmless: Record<string, Changes> = {
        "other words": { "nas.shares": { description: "New words" } },
        "a milder effect": { "nas.fan": { effect: "none" } },
        "fields added to a tier": { "nas.shares": { tiers: { names: { fields: ["name", "owner"] } } } },
        "a tier that is gone": { "nas.shares": { tiers: { all: { reduce: "full" } }, tier_order: ["all"] } },
        "another schema": { "nas.shares": { output_schema: { type: "array" } } },
        "a change to something it doesn't use": { "nas.metrics": { effect: "destructive", labels: ["sensitive"] } },
    };
    for (const [name, changes] of Object.entries(harmless)) {
        it(`does not for ${name}, and leaves an open view alone`, async (t) => {
            const { stateDir, gate, install, restart, open, call, slotOf } = setup(t);
            await install({ uses: ["nas.fan", "nas.shares"] });
            const { id } = slotOf().active!;
            const session = open();
            for (let times = 0; times < 3; times++) {
                restart("nas", changes);
            }

            assert.deepEqual((await call(session)).signal?.value, [{ name: "media" }]);
            assert.deepEqual(start(stateDir, changes).slotOf().pausedBy, []);
            assert.equal(slotOf().active!.id, id);
            assert.equal(gate.listRevisions("app").length, 1);
        });
    }

    it("does not for a label less, and goes on asking as before", async (t) => {
        const { stateDir } = setup(t);
        await start(stateDir, PRIVATE).install();
        const { restart, open, call } = start(stateDir, PRIVATE);
        const session = open();
        restart("nas");
        assert.equal((await call(session, "web.search")).required_confirmation, "per_invocation");
    });

    it("does not for a source that is offline, or for the user's own settings", async (t) => {
        const { stateDir, install } = setup(t);
        await install();
        assert.deepEqual(start(stateDir, {}, "", ["web"]).slotOf().pausedBy, []);

        const yaml = `servers: { nas: { command: ["nas"], private: true, defaults: { effect: destructive } } }`;
        assert.deepEqual(start(stateDir, {}, yaml).slotOf().pausedBy, []);

        // The user has the last word on what a tool does, whatever its source says
        const override = `servers: { nas: { command: ["nas"], overrides: { shares: { labels: [] } } } }`;
        assert.deepEqual(start(stateDir, PRIVATE, override).slotOf().pausedBy, []);
    });

    it("leaves other apps alone, and tells who follows this one", async (t) => {
        const { install, restart, open, call } = setup(t);
        const slot = await install();
        await install({ id: "other", uses: ["web.search"] });
        const session = open("other");
        const seen: string[] = [];
        slot.pausedBy$.subscribe((changes) => seen.push(changes.join()));
        slot.component$("view").subscribe((view) => seen.push(view ? "view" : "no view"));

        restart("nas", PRIVATE);
        restart("nas", PRIVATE);
        assert.equal((await call(session, "web.search")).status, "ok");
        assert.deepEqual(seen, ["", "view", NOW_PRIVATE, "no view"]);
    });

    it("lets it go on without asking once the source is back to what it was", async (t) => {
        const { stateDir, gate, queue, install, restart, open, call } = setup(t);
        const slot = await install();
        const { id } = slot.active!;
        const before = open();
        restart("nas", PRIVATE);
        await queue.renew("app");
        assert.ok(slot.waiting);

        restart("nas");
        await queue.renew("app");
        assert.deepEqual([slot.pausedBy, slot.waiting, slot.active!.id], [[], null, id]);
        assert.equal((await call(before)).code, "SESSION_ENDED");
        assert.equal((await call(open())).status, "ok");
        assert.deepEqual(gate.listRevisions("app").map(({ status }) => status), ["outdated", "active"]);

        // The offer is still on disk, and is good again if the source changes again
        assert.equal(start(stateDir).slotOf().waiting, null);
        assert.ok(start(stateDir, PRIVATE).slotOf().waiting);
    });
});

describe("Going on after a source changed (M7.5)", () => {
    it("offers the same code with what it means now, and traces the rest to the first approval", async (t) => {
        const { stateDir, gate, queue, install, restart, open, call } = setup(t);
        const slot = await install();
        const first = slot.active!;
        restart("nas", PRIVATE);
        await queue.renew("app");

        assert.deepEqual(slot.waiting?.reasons, [NOW_PRIVATE]);
        assert.throws(() => open(), isPaused, "it only waits");
        gate.approveApp("app", gate.approvalDigest(gate.getApp("app")!));

        assert.deepEqual(slot.pausedBy, []);
        assert.equal((await call(open(), "web.search")).required_confirmation, "per_invocation");
        const [accepted] = gate.listRevisions("app");
        assert.equal(slot.active!.parent_id, first.id);
        assert.deepEqual([accepted.number, accepted.status, accepted.decision?.by], [2, "active", "user"]);
        assert.deepEqual(accepted.changes, { reasons: [NOW_PRIVATE], removed: [], components: [] });
        const from = gate.accessOrigins("app").map((o) => [o.capability_id, o.granted_by?.number]);
        assert.deepEqual(from, [["nas.shares", 2], ["web.search", 1]]);

        // Settled: neither another restart of the source nor one of wyco brings it up again
        restart("nas", PRIVATE);
        await queue.renew("app");
        const later = start(stateDir, PRIVATE);
        await later.queue.renew("app");
        assert.deepEqual([later.slotOf().pausedBy, later.slotOf().waiting], [[], null]);
        assert.equal(gate.listRevisions("app").length, 2);
    });

    it("takes a no for an answer until something else changes", async (t) => {
        const { stateDir, gate, queue, install, restart, slotOf } = setup(t);
        await install();
        restart("nas", PRIVATE);
        await queue.renew("app");
        gate.declineUpdate("app");
        await queue.renew("app");
        assert.deepEqual([slotOf().waiting, slotOf().pausedBy], [null, [NOW_PRIVATE]]);

        const same = start(stateDir, PRIVATE);
        await same.queue.renew("app");
        assert.equal(same.slotOf().waiting, null);

        same.restart("nas", { "nas.shares": { labels: ["sensitive", "untrusted"] } });
        await same.queue.renew("app");
        assert.equal(same.slotOf().waiting?.reasons.length, 2);
    });

    it("offers it also if the user had turned down an unrelated update before", async (t) => {
        const { gate, queue, submit, install, restart, slotOf } = setup(t);
        await install();
        await submit(manifestOf({ uses: ["nas.shares", "nas.fan", "web.search"] }));
        gate.declineUpdate("app");
        restart("nas", PRIVATE);
        await queue.renew("app");
        assert.deepEqual(slotOf().waiting?.reasons, [NOW_PRIVATE]);
    });

    it("needs an agent when the capability is gone, and nobody if the new version does without it", async (t) => {
        const { queue, submit, install, restart, slotOf, open, call } = setup(t);
        await install();
        restart("web", { "web.search": null });
        await queue.renew("app");
        assert.equal(slotOf().waiting, null);

        const { response } = await submit(manifestOf({ uses: ["nas.shares"], version: "2.0.0" }));
        assert.equal((response as { update: string }).update, "active");
        assert.deepEqual(slotOf().pausedBy, []);
        assert.equal((await call(open())).status, "ok");
    });

    it("prepares a waiting update again if a source changes meanwhile, and takes no answer to the old one", async (t) => {
        const { gate, queue, submit, install, restart, slotOf } = setup(t);
        await install({ uses: ["web.search"] });
        await submit(manifestOf({ version: "2.0.0" }), VIEW.replace("Shares", "New"));
        const old = slotOf().waiting!;
        const digest = gate.approvalDigest(gate.getApp("app")!);

        restart("nas", PRIVATE);
        assert.equal(slotOf().waiting, null);
        assert.throws(() => gate.approveApp("app", digest), /changed since it was displayed/);
        assert.throws(() => gate.approveApp("app"), /no finished update/);
        assert.deepEqual(slotOf().pausedBy, [], "what runs doesn't use it");

        await queue.renew("app");
        const { revision } = slotOf().waiting!;
        assert.notEqual(revision.id, old.revision.id);
        assert.deepEqual(revision.submitted_by, { actor: "agent", actor_id: "codex" });
        assert.equal(revision.files.view.source, old.revision.files.view.source);
        assert.deepEqual(revision.access.view!.capabilities[0].labels, ["sensitive"]);
        assert.throws(() => gate.approveApp("app", digest), /changed since it was displayed/);
        gate.approveApp("app");
        assert.deepEqual(slotOf().pausedBy, []);
    });
});

describe("A source that changes while an app is being built (M7.5)", () => {
    const FAN = manifestOf({ uses: ["nas.fan"] });
    const REPEATS = `import { fan } from "@wyco/nas";
export default function View() { return <button onClick={() => fan().subscribe()}>Fan</button>; }`;
    const isStale = (err: unknown) => err instanceof RevisionError && err.code === "STALE_SOURCE";

    /** Changes the source once the code is built, and before it is saved. */
    function changeOnceBuilt(t: TestContext, { gate, restart }: ReturnType<typeof setup>, says: Changes) {
        const submitUpdate = gate.submitUpdate.bind(gate);
        const once = t.mock.method(gate, "submitUpdate", (...args: Parameters<typeof submitUpdate>) => {
            once.mock.restore();
            restart("nas", says);
            return submitUpdate(...args);
        });
    }

    it("refuses code for a tool that now acts, which the user would approve as an action", async (t) => {
        const app = setup(t);
        app.restart("nas", { "nas.fan": { effect: "none" } });
        changeOnceBuilt(t, app, {});

        await assert.rejects(app.submit(FAN, REPEATS), isStale);
        assert.equal(app.slotOf().waiting, null);
        assert.deepEqual(app.gate.listRevisions("app"), []);

        // Built against what the source says now, it turns out not to fit
        const { status, response } = await app.submit(FAN, REPEATS);
        assert.equal(status, 400);
        assert.match(JSON.stringify(response), /'subscribe' does not exist on type 'Promise/);
    });

    it("does not let an update go live that was built for another result", async (t) => {
        const app = setup(t);
        const { id } = (await app.install()).active!;
        const numbers = { type: "array", items: { type: "object", properties: { name: { type: "number" } } } };
        changeOnceBuilt(t, app, { "nas.shares": { output_schema: numbers } });
        await assert.rejects(app.submit(manifestOf({ version: "2.0.0" })), isStale);
        assert.equal(app.slotOf().active!.id, id);
    });

    it("refuses it as well if the tool is gone, and then says which", async (t) => {
        const app = setup(t);
        changeOnceBuilt(t, app, { "nas.shares": null });
        await assert.rejects(app.submit(manifestOf()), isStale);
        const { response } = await app.queue.submit("app", { actor: "agent", actor_id: "codex" }, { view: VIEW });
        assert.match(JSON.stringify(response), /\"nas.shares\\" is not registered/);
    });

    it("accepts it if only words changed, or a tool that it does not use", async (t) => {
        const app = setup(t);
        const reworded = { type: "object", properties: {}, description: "Nothing to fill in" };
        changeOnceBuilt(t, app, {
            "nas.shares": { description: "New words", input_schema: reworded },
            "nas.metrics": { labels: ["sensitive"] },
        });
        await app.submit(manifestOf());
        assert.ok(app.slotOf().waiting);
    });

    it("offers a paused app with code for what its source said last", async (t) => {
        const app = setup(t);
        app.restart("nas", { "nas.fan": { effect: "none" } });
        await app.submit(FAN, `import { fan } from "@wyco/nas";
export default function View() { return <button onClick={() => void fan()}>Fan</button>; }`);
        app.gate.approveApp("app");
        createDaemonApp(app.gate);

        app.restart("nas", { "nas.fan": { effect: "none", labels: ["sensitive"] } });
        changeOnceBuilt(t, app, { "nas.fan": { effect: "mutating", labels: ["sensitive"] } });
        const { revision } = await firstValueFrom(app.slotOf().waiting$.pipe(filter((waiting) => waiting !== null)));
        assert.equal(revision.access.view!.capabilities[0].effect, "mutating");
        assert.match(revision.files.view.bundle!, /__wycoInvokePromise\("nas.fan"/);
        assert.equal(app.gate.listRevisions("app").length, 2);
    });

    it("tells of every change that would have an app refused, also behind a setting of the user", () => {
        const registry = new CapabilityRegistry();
        const yaml = `servers: { nas: { command: ["nas"], overrides: { shares: { labels: [] } } } }`;
        registry.loadConfig(parseWycoYaml(yaml));
        const guessing = (labels: CapabilityLabel[]) =>
            offerOf("nas", { "nas.shares": { labels } }).map((offer) => ({ ...offer, declared: { labels: [] } }));
        registry.connect("nas", guessing(["sensitive"]));
        const manifest = manifestOf({ uses: ["nas.shares"] });
        const before = builtNow(manifest, registry);
        const changed: string[] = [];
        registry.changes$.subscribe((ids) => changed.push(...ids));

        registry.replace("nas", guessing([]));
        assert.notDeepEqual(builtNow(manifest, registry), before);
        assert.deepEqual(changed, ["nas.shares"]);
    });
});

describe("What is still open when a source changes (M7.5)", () => {
    it("ends the streams of a paused app", { timeout: 5_000 }, async (t) => {
        const { gate, install, restart, open } = setup(t);
        await install({ uses: ["nas.shares", "nas.metrics"] });
        const stream = gate.callAsApp({ sessionId: open(), capabilityId: "nas.metrics", input: {} });
        assert.ok(stream.status === "ok");
        const values = lastValueFrom(stream.signal$.pipe(toArray()));

        restart("nas", PRIVATE);
        assert.equal((await values).length, 1);
    });

    it("takes back what a view asked, and what it was allowed but had not done", async (t) => {
        const { stateDir } = setup(t);
        const destructive: Changes = { "nas.fan": { effect: "destructive" } };
        await start(stateDir, destructive).install({ uses: ["nas.fan", "web.search"] });
        const { gate, calls, restart, open, call } = start(stateDir, destructive);
        const session = open();
        const allowed = (await call(session, "nas.fan")).request_id!;
        await gate.decideRequest(allowed, "confirmation", "approve", "nas.fan");
        await call(session, "nas.fan");
        assert.equal(gate.approvals.list().length, 2);

        restart("web", { "web.search": { labels: ["external", "untrusted"] } });
        assert.deepEqual(gate.approvals.list(), []);
        restart("web");
        assert.equal((await call(open(), "nas.fan", allowed)).status, "awaiting_approval");
        assert.deepEqual(calls, []);
    });

    it("takes back an agent's question about a capability that changed, and no other", async (t) => {
        const { gate, calls, restart } = setup(t);
        const ask = async (capabilityId: string) =>
            (await gate.invokeAsAgent({ capabilityId, channel: "agent", input: {}, purpose: "Try" })).request_id!;
        const [fan, search] = [await ask("nas.fan"), await ask("web.search")];

        restart("nas", { "nas.fan": { effect: "destructive" } });
        assert.deepEqual(gate.approvals.list().map(({ id }) => id), [search]);
        await assert.rejects(gate.decideRequest(fan, "confirmation", "approve"), /expired/);
        assert.equal(gate.approvals.collect(fan)?.status, "expired");
        assert.deepEqual(calls, []);
    });

    it("takes back new props for a view that was replaced or paused, but not for the first one", async (t) => {
        const { gate, submit, restart } = setup(t);
        const by = { actor: "agent" as const, actor_id: "codex" };
        const propose = () => gate.updateAppProps({ appId: "app", props: { title: "New" }, by });
        const pending = () => gate.approvals.list().filter(({ kind }) => kind === "props").length;

        await submit(manifestOf());
        propose();
        gate.approveApp("app");
        assert.equal(pending(), 1);

        await submit(manifestOf(), VIEW.replace("Shares", "Restyled"));
        assert.equal(pending(), 0);
        propose();
        restart("nas", PRIVATE);
        assert.equal(pending(), 0);
    });
});

describe("Programs of a paused app (M7.5)", () => {
    /** Records what a program runner asks for. */
    function runner(gate: WycoGate) {
        const log: string[] = [];
        let running = false;
        const supervisor = {
            isRunning: () => running,
            startWatcher: () => {
                running = true;
                log.push("start");
            },
            stopWatcher: async () => {
                await new Promise((resolve) => setTimeout(resolve, 5));
                if (running) {
                    log.push("stop");
                }
                running = false;
            },
            forgetEmissions: () => log.push("forget"),
        };
        const programs = new ProgramRunner(gate, supervisor as unknown as WorkerSupervisor);
        log.length = 0;
        /** Until everything asked for so far is done. */
        const settled = () => new Promise((resolve) => setTimeout(resolve, 40));
        return { log, programs, settled };
    }
    const WITH_PROGRAM: AppOptions = { uses: ["web.search"], programUses: ["nas.shares"] };

    it("stops one that runs, forgets what it sent, and starts it again if the change is undone", async (t) => {
        const { gate, install, restart } = setup(t);
        await install(WITH_PROGRAM);
        const { log, programs, settled } = runner(gate);
        await programs.start("app");

        restart("nas", PRIVATE);
        await settled();
        assert.deepEqual(log.splice(0), ["start", "forget", "stop"]);
        await assert.rejects(programs.start("app"), isPaused);

        restart("nas");
        await settled();
        assert.deepEqual(log.splice(0), ["forget", "start"]);

        // So quickly that it had no time to stop: its session is over all the same
        restart("nas", PRIVATE);
        restart("nas");
        await settled();
        assert.deepEqual(log, ["forget", "forget", "stop", "start"]);
    });

    it("starts none that did not run, that the user stopped, or that means something else now", async (t) => {
        const { gate, queue, install, restart } = setup(t);
        await install(WITH_PROGRAM);
        const { log, programs, settled } = runner(gate);
        restart("nas", PRIVATE);
        restart("nas");
        await settled();
        assert.ok(!log.includes("start"));

        await programs.start("app");
        restart("nas", PRIVATE);
        await programs.stop("app");
        restart("nas");
        await settled();
        assert.equal(log.filter((entry) => entry === "start").length, 1);

        await programs.start("app");
        restart("nas", PRIVATE);
        await queue.renew("app");
        gate.approveApp("app");
        await settled();
        assert.equal(log.filter((entry) => entry === "start").length, 2, "the user chooses that when they allow it");
    });
});

describe("What the shell and agents are told about a paused app (M7.5)", () => {
    it("says what changed, offers it by itself, and opens nothing", async (t) => {
        const { gate, install, restart } = setup(t);
        await install({ programUses: [] });
        const auth = new DaemonAuth();
        const app = createDaemonApp(gate, undefined, { auth });
        const request = async (token: string, method: string, route: string, body?: object) => {
            const headers = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
            const res = await app.request(route, { method, headers, body: body && JSON.stringify(body) });
            return { status: res.status, body: JSON.parse(await res.text()) };
        };
        const asUser = (method: string, route: string, body?: object) => request(auth.shellToken, method, route, body);
        const asAgent = (method: string, route: string, body?: object) => request(auth.agentToken, method, route, body);
        const summary = async () => (await asUser("GET", "/apps")).body.apps[0];
        const { view_key: viewKey } = await summary();

        restart("nas", PRIVATE);
        const paused = await summary();
        assert.deepEqual([paused.paused_by, paused.view_key, paused.frozen], [[NOW_PRIVATE], null, true]);
        assert.equal((await asUser("GET", "/apps/app/view-bundle")).body.code, "PAUSED");
        assert.equal((await asUser("POST", "/apps/app/sessions", { view_key: viewKey })).body.code, "PAUSED");
        assert.match((await asUser("POST", "/apps/app/start")).body.error, /is paused/);

        const opened = await asAgent("POST", "/apps/app/open", { props: { title: "New" } });
        assert.deepEqual([opened.status, opened.body.status], [403, "paused"]);
        assert.match(opened.body.message, /now counts as returning private data/);
        assert.deepEqual((await asAgent("GET", "/apps")).body.apps[0].paused_by, [NOW_PRIVATE]);
        const { paused_by: changes, environments } = (await asAgent("GET", "/apps/app")).body;
        assert.deepEqual(changes, [NOW_PRIVATE]);
        assert.ok(environments.view);

        const deadline = Date.now() + 8000;
        while (!(await summary()).requires_reapproval) {
            assert.ok(Date.now() < deadline, "It was not offered");
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        const { approval_digest: digest, access, approved_access: before } = await summary();
        const labelsOf = (uses: Array<{ id: string; labels: string[] }>) => uses.find(({ id }) => id === "nas.shares")!.labels;
        assert.deepEqual([labelsOf(before), labelsOf(access)], [[], ["sensitive"]], "the shell shows the difference");

        assert.equal((await asUser("POST", "/apps/app/approve", { digest })).status, 200);
        const allowed = await summary();
        assert.deepEqual([allowed.paused_by, typeof allowed.view_key], [[], "string"]);
        assert.ok((await asAgent("POST", "/apps/app/open")).body.ok);
    });
});
