import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { COMPONENT_NAMES, type ApplicationManifest, type DecisionRecord } from "@wyco/core";
import {
    AuditLog,
    DiskAppStore,
    SessionError,
    WycoGate,
    safeAppDirName,
} from "../../dist/exports.js";
import { builtNow } from "../helpers.ts";

const APP_ID = "app_trace";
const SECRET = "PRIVATE-VALUE";

interface Version {
    code?: string;
    /** The level of `mail.read`, by the component that uses it. */
    view?: "count" | "full";
    watcher?: "count" | "full";
    sends?: boolean;
    limit?: number;
}

function manifestOf({ view, watcher, sends, limit }: Version): ApplicationManifest {
    const tier = view ?? watcher;
    const readers = COMPONENT_NAMES.filter((name) => (name === "view" ? view : watcher) !== undefined);
    return {
        id: APP_ID,
        name: "Trace",
        version: "1.0.0",
        purpose: "Trace access",
        capabilities: [
            ...(tier ? [{ id: "mail.read", tier, used_by: readers, ...(limit ? { max_calls_per_minute: limit } : {}) }] : []),
            ...(sends ? [{ id: "mail.send", tier: "full", used_by: ["view" as const] }] : []),
        ],
        components: {
            view: {
                entry: "view.tsx",
                runtime: "browser_iframe",
            },
            watcher: {
                entry: "watcher.ts",
                runtime: "deno_worker",
                output_schema: { type: "object", properties: {}, additionalProperties: false },
            },
        },
    };
}

const installationFile = (stateDir: string) =>
    path.join(stateDir, "apps", safeAppDirName(APP_ID), "installation.json");

/** As wyco saved them before it kept where access came from. */
function forgetGrants(stateDir: string): void {
    const file = installationFile(stateDir);
    const installation = JSON.parse(fs.readFileSync(file, "utf8"));
    for (const decision of Object.values<{ access_from?: unknown }>(installation.decisions)) {
        assert.ok(decision.access_from);
        delete decision.access_from;
    }
    fs.writeFileSync(file, JSON.stringify(installation));
}

const revisionDir = (stateDir: string, revisionId: string) =>
    path.join(stateDir, "apps", safeAppDirName(APP_ID), "revisions", revisionId);

function open(stateDir: string) {
    const gate = new WycoGate({
        store: new DiskAppStore(stateDir),
        audit: new AuditLog(path.join(stateDir, "audit.jsonl")),
    });
    const mail = {
        server_id: "mail",
        shape: "request" as const,
        labels: [],
        input_schema: { type: "object", properties: { to: { type: "string" } }, additionalProperties: false },
        output_schema: { type: "array", items: { type: "string" } },
        attested: true,
    };
    gate.registry.register(
        {
            ...mail,
            id: "mail.read",
            description: "Read mail",
            effect: "none",
            tiers: { count: { reduce: "count" }, full: { reduce: "full" } },
            tier_order: ["count", "full"],
        },
        async () => [SECRET],
    );
    gate.registry.register(
        {
            ...mail,
            id: "mail.send",
            description: "Send mail",
            effect: "destructive",
            tiers: { full: { reduce: "full" } },
            tier_order: ["full"],
        },
        async () => {
            throw new Error(SECRET);
        },
    );
    gate.registry.register(
        {
            ...mail,
            id: "mail.private",
            description: "Read private mail",
            labels: ["sensitive"],
            effect: "none",
            tiers: { full: { reduce: "full" } },
            tier_order: ["full"],
        },
        async () => [SECRET],
    );
    gate.registry.register(
        {
            ...mail,
            id: "mail.watch",
            description: "Follow new mail",
            shape: "stream",
            effect: "none",
            tiers: { full: { reduce: "full" } },
            tier_order: ["full"],
        },
        async () => [SECRET],
    );

    gate.hydrateFromStore();

    const install = (version: Version) => {
        const manifest = manifestOf(version);
        gate.planApp(manifest);
        const { code = "code" } = version;
        const { status, revision } = gate.submitUpdate(APP_ID, {
            parentId: gate.getApp(APP_ID)!.active?.id ?? null,
            manifest,
            environments: builtNow(manifest, gate.registry),
            files: {
                view: { source: code, bundle: code },
                watcher: { source: code, bundle: code },
            },
        });
        if (status !== "active") {
            gate.approveApp(APP_ID);
        }
        return revision;
    };
    const call = (component: "view" | "watcher", capabilityId: string, input: unknown = {}) =>
        gate.invokeAsApp({ sessionId: gate.openSession(APP_ID, component).id, capabilityId, input });
    const last = (): DecisionRecord => gate.audit.list().at(-1)!;
    const origins = () =>
        Object.fromEntries(
            gate.accessOrigins(APP_ID).map((o) => [o.capability_id, o.granted_by?.number ?? null]),
        );
    return { gate, install, call, last, origins };
}

function setup(t: TestContext) {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-trace-"));
    t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
    return { stateDir, ...open(stateDir) };
}

describe("Which change granted access (M7)", () => {
    it("names the last update that widened it, not later ones that left it alone", (t) => {
        const { install, origins } = setup(t);
        install({ view: "count" });
        assert.deepEqual(origins(), { "mail.read": 1 });
        install({ view: "count", code: "new code" });
        assert.deepEqual(origins(), { "mail.read": 1 });
        install({ view: "count", sends: true });
        assert.deepEqual(origins(), { "mail.read": 1, "mail.send": 3 });
        install({ view: "full", sends: true });
        assert.deepEqual(origins(), { "mail.read": 4, "mail.send": 3 });
        install({ view: "count", sends: true });
        assert.deepEqual(origins(), { "mail.read": 4, "mail.send": 3 }, "narrowing grants nothing");
    });

    it("starts again when access was given up and then asked for again", (t) => {
        const { install, origins } = setup(t);
        install({ view: "count" });
        install({});
        assert.deepEqual(origins(), {});
        install({ view: "count" });
        assert.deepEqual(origins(), { "mail.read": 3 });
    });

    it("tells the view and the program apart", async (t) => {
        const { install, call, last } = setup(t);
        install({ view: "count" });
        install({ view: "count", watcher: "count" });
        await call("view", "mail.read");
        assert.equal(last().trace?.access_from?.revision_number, 1);
        await call("watcher", "mail.read");
        assert.equal(last().trace?.access_from?.revision_number, 2);
    });

    it("names the update that the remaining component got it from", (t) => {
        const { install, origins } = setup(t);
        install({ view: "count" });
        install({ view: "count", watcher: "count" });
        assert.deepEqual(origins(), { "mail.read": 2 });
        install({ view: "count" });
        assert.deepEqual(origins(), { "mail.read": 1 });
    });

    it("saves it with the decision, for each component", (t) => {
        const { stateDir, gate, install } = setup(t);
        const first = install({ view: "count" });
        const second = install({ view: "count", watcher: "count" });
        const third = install({ view: "count", watcher: "count", code: "new code" });
        const manifest = manifestOf({ view: "full" });
        gate.planApp(manifest);
        const files = { source: "x", bundle: "x" };
        const { revision: declined } = gate.submitUpdate(APP_ID, {
            parentId: third.id,
            manifest,
            environments: builtNow(manifest, gate.registry),
            files: { view: files, watcher: files },
        });
        gate.declineUpdate(APP_ID);

        const { decisions } = JSON.parse(fs.readFileSync(installationFile(stateDir), "utf8"));
        const grant = (component: string, { id, number }: typeof first) => ({
            component,
            capability_id: "mail.read",
            revision_id: id,
            revision_number: number,
        });
        const both = [grant("view", first), grant("watcher", second)];
        assert.deepEqual(decisions[first.id].access_from, [grant("view", first)]);
        assert.deepEqual(decisions[second.id].access_from, both);
        assert.equal(decisions[third.id].by, "policy");
        assert.deepEqual(decisions[third.id].access_from, both);
        assert.equal(decisions[declined.id].outcome, "declined");
        assert.equal("access_from" in decisions[declined.id], false);

        // The shell asks for it separately
        for (const { decision } of [...gate.listRevisions(APP_ID), gate.accessOrigins(APP_ID)[0].granted_by!]) {
            assert.deepEqual(Object.keys(decision!), ["outcome", "by", "at"]);
        }
    });

    it("still knows it when the older update is damaged or gone, or a source is not connected", async (t) => {
        const { stateDir, install } = setup(t);
        const first = install({ view: "count" });
        install({ view: "count", code: "new code" });
        const dir = revisionDir(stateDir, first.id);
        const damage: Record<string, () => void> = {
            intact: () => {},
            changed: () => fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifestOf({ view: "full" }))),
            gone: () => fs.rmSync(dir, { recursive: true }),
        };

        for (const [name, harm] of Object.entries(damage)) {
            harm();
            const disconnected = new WycoGate({ store: new DiskAppStore(stateDir) });
            disconnected.hydrateFromStore();
            for (const gate of [open(stateDir).gate, disconnected]) {
                const [{ granted_by: from }] = gate.accessOrigins(APP_ID);
                assert.deepEqual([from?.id, from?.number, from?.decision?.by], [first.id, 1, "user"], name);
            }
        }

        // Records of calls name it too, and so does whatever comes next
        const { install: update, call, last, origins } = open(stateDir);
        update({ view: "count", sends: true });
        assert.deepEqual(origins(), { "mail.read": 1, "mail.send": 3 });
        await call("view", "mail.read");
        assert.equal(last().trace?.access_from?.revision_id, first.id);
    });

    it("works it out for updates from before it was saved, and saves it from then on", (t) => {
        const { stateDir, install } = setup(t);
        const first = install({ view: "count" });
        install({ view: "count", sends: true });
        install({ view: "count", sends: true, code: "new code" });
        forgetGrants(stateDir);

        const later = open(stateDir);
        assert.deepEqual(later.origins(), { "mail.read": 1, "mail.send": 2 });
        later.install({ view: "count", sends: true, code: "newer code" });
        fs.rmSync(revisionDir(stateDir, first.id), { recursive: true });
        assert.deepEqual(open(stateDir).origins(), { "mail.read": 1, "mail.send": 2 });
    });

    it("does not guess what it cannot work out, also not after another update", (t) => {
        const { stateDir, install } = setup(t);
        const first = install({ view: "count" });
        install({ view: "count", sends: true });
        forgetGrants(stateDir);
        fs.rmSync(revisionDir(stateDir, first.id), { recursive: true });
        assert.deepEqual(open(stateDir).origins(), { "mail.read": null, "mail.send": null });

        open(stateDir).install({ view: "count", sends: true, code: "new code" });
        assert.deepEqual(open(stateDir).origins(), { "mail.read": null, "mail.send": null });
        // Known for the program now, but still not for the view
        open(stateDir).install({ view: "count", watcher: "count", sends: true });
        assert.deepEqual(open(stateDir).origins(), { "mail.read": null, "mail.send": null });
        open(stateDir).install({ view: "full", watcher: "full", sends: true });
        assert.deepEqual(open(stateDir).origins(), { "mail.read": 5, "mail.send": null });
    });

    it("answers the same after a restart", (t) => {
        const { stateDir, install } = setup(t);
        install({ view: "count" });
        install({ view: "full" });
        install({ view: "full", code: "new code" });
        const [access] = open(stateDir).gate.accessOrigins(APP_ID);
        assert.equal(access.granted_by?.number, 2);
        assert.equal(access.granted_by?.decision?.by, "user");
    });

    it("uses the same rules as asking does", (t) => {
        const { install, origins } = setup(t);
        install({ view: "count" });
        install({ view: "count", limit: 5 });
        assert.deepEqual(origins(), { "mail.read": 1 });
        install({ view: "count" });
        assert.deepEqual(origins(), { "mail.read": 3 });
    });
});

describe("Tracing records to a revision (M7)", () => {
    it("links installing, starting, calls and refusals to the version and component", async (t) => {
        const { gate, install, call } = setup(t);
        const revision = install({ view: "count", limit: 1 });
        await call("view", "mail.read");
        await call("view", "mail.read");
        await call("view", "mail.send");
        await call("view", "mail.read", { unknown: SECRET });

        const records = gate.audit.list();
        for (const { trace } of records) {
            assert.equal(trace?.revision_id, revision.id);
            assert.equal(trace?.installation_id, revision.installation_id);
        }
        const shown = records
            .filter(({ action }) => !action.startsWith("start:"))
            .map((r) => [r.action, r.outcome, r.trace?.component, r.details?.reason]);
        assert.deepEqual(shown, [
            ["approve_manifest", "granted", undefined, undefined],
            ["invoke:mail.read", "granted", "view", undefined],
            ["invoke:mail.read", "denied", "view", "rate_limited"],
            ["invoke:mail.send", "denied", "view", "outside_component_scope"],
            ["invoke:mail.read", "denied", "view", "invalid_input"],
        ]);
        assert.equal(records.filter(({ action }) => action === "start:view").length, 4);
    });

    it("records refusals of streams too", async (t) => {
        const { gate, install, last } = setup(t);
        install({ view: "count" });
        const sessionId = gate.openSession(APP_ID, "view").id;
        gate.callAsApp({ sessionId, capabilityId: "mail.watch", input: {} });
        assert.equal(last().action, "stream:mail.watch");
        assert.equal(last().outcome, "denied");
    });

    it("traces what the user answered to the version that asked", async (t) => {
        const { gate, install, call, last } = setup(t);
        install({ view: "count", sends: true });
        const asking = install({ view: "count", sends: true, code: "new code" });
        const { request_id: id } = await call("view", "mail.send", { to: SECRET });
        await gate.decideRequest(id!, "confirmation", "decline");
        assert.equal(last().action, "confirm:mail.send");
        assert.equal(last().trace?.revision_id, asking.id);
        assert.equal(last().trace?.access_from?.revision_number, 1);
    });

    it("names the user who answered a call, and who had asked to make it", async (t) => {
        const { gate, install, call } = setup(t);
        install({ view: "count", sends: true });
        const answers = () =>
            gate.audit
                .list()
                .filter(({ action }) => /^(confirm|release|invoke):/.test(action))
                .map((r) => [r.action, r.actor, r.requested_by?.actor, r.requested_by?.actor_id]);

        const { request_id: byApp } = await call("view", "mail.send", { to: SECRET });
        await gate.decideRequest(byApp!, "confirmation", "decline");
        assert.deepEqual(answers(), [["confirm:mail.send", "user", "app", APP_ID]]);

        const { request_id: byAgent } = await gate.invokeAsAgent({
            capabilityId: "mail.private",
            channel: "agent",
            input: {},
            purpose: "Read it",
            actorId: "claude",
        });
        await gate.decideRequest(byAgent!, "release", "approve");
        assert.deepEqual(answers().slice(1), [
            ["invoke:mail.private", "agent", undefined, undefined],
            ["release:mail.private", "user", "agent", "claude"],
        ]);
    });

    it("records a call that fails, because it may still have had effects", async (t) => {
        const { stateDir, gate, install, last } = setup(t);
        install({ sends: true });
        const sessionId = gate.openSession(APP_ID, "view").id;
        const send = (confirmationId?: string) =>
            gate.invokeAsApp({ sessionId, capabilityId: "mail.send", input: {}, confirmationId });
        const { request_id: id } = await send();
        await gate.decideRequest(id!, "confirmation", "approve", "mail.send");
        await assert.rejects(send(id));
        assert.equal(last().action, "invoke:mail.send");
        assert.equal(last().outcome, "granted");
        assert.doesNotMatch(fs.readFileSync(path.join(stateDir, "audit.jsonl"), "utf8"), new RegExp(SECRET));
    });

    it("records an update that was allowed but could not be used", (t) => {
        const { stateDir, gate, install, last } = setup(t);
        const first = install({});
        const manifest = manifestOf({ view: "full" });
        gate.planApp(manifest);
        const files = { source: "x", bundle: "x" };
        const { revision } = gate.submitUpdate(APP_ID, {
            parentId: first.id,
            manifest,
            environments: builtNow(manifest, gate.registry),
            files: { view: files, watcher: files },
        });
        const altered = JSON.stringify({ source: "y", bundle: "y" });
        fs.writeFileSync(path.join(revisionDir(stateDir, revision.id), "view.component.json"), altered);

        assert.throws(() => gate.approveApp(APP_ID));
        assert.equal(last().action, `activate_revision:${APP_ID}`);
        assert.equal(last().outcome, "denied");
        assert.equal(last().trace?.revision_id, revision.id);
        assert.equal(last().actor, "policy", "wyco refused it, although the user had allowed it");
        assert.deepEqual(last().details, { by: "user", reason: "CORRUPT" });
        assert.equal(gate.getApp(APP_ID)!.active?.id, first.id);
    });

    it("records nothing for a session that was refused", (t) => {
        const { gate, install } = setup(t);
        install({});
        const before = gate.audit.list().length;
        assert.throws(() => gate.openSession(APP_ID, "view", "old key"), SessionError);
        assert.equal(gate.audit.list().length, before);
    });
});

describe("Keeping the log across restarts (M7)", () => {
    const entry = { actor: "app" as const, actor_id: "a", purpose: "p", outcome: "granted" as const };

    it("shows earlier records, skips damaged ones, and does not join onto a cut-off line", (t) => {
        const { stateDir } = setup(t);
        const file = path.join(stateDir, "log.jsonl");
        new AuditLog(file).record({ ...entry, action: "first" });
        fs.appendFileSync(file, 'not json\n{"id":"dec_cut');

        const second = new AuditLog(file);
        second.record({ ...entry, action: "second" });
        const actions = (log: AuditLog) => log.list().map((r) => r.action);
        assert.deepEqual(actions(second), ["first", "second"]);
        assert.deepEqual(actions(new AuditLog(file)), ["first", "second"]);
        assert.deepEqual(second.list({ limit: 1 }).map((r) => r.action), ["second"]);
    });

    it("goes on after a record that only fitted in part", (t) => {
        const { stateDir } = setup(t);
        const file = path.join(stateDir, "log.jsonl");
        const log = new AuditLog(file);
        const append = t.mock.method(fs, "appendFileSync", (_file: string, text: string) => {
            append.mock.restore();
            fs.appendFileSync(file, text.slice(0, 20));
            throw new Error("ENOSPC");
        });
        assert.throws(() => log.record({ ...entry, action: "lost" }), /ENOSPC/);
        log.record({ ...entry, action: "next" });
        for (const kept of [log, new AuditLog(file)]) {
            assert.deepEqual(kept.list().map((r) => r.action), ["next"]);
        }
    });
});
