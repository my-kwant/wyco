import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { CapabilityDescriptor, DecisionRecord, UnitManifest } from "@wyco/core";
import { AuditLog, DiskUnitStore, SessionError, WycoGate } from "../../dist/exports.js";
import { install as installUnits, submit, view } from "../helpers.ts";

const SECRET = "PRIVATE-VALUE";

interface Version {
    code?: string;
    /** The level of `mail.read`. */
    reads?: "count" | "full";
    sends?: boolean;
    limit?: number;
}

function manifestOf({ reads, sends, limit }: Version): UnitManifest {
    return view({
        ...(reads ? { "mail.read": { tier: reads, ...(limit ? { max_calls_per_minute: limit } : {}) } } : {}),
        ...(sends ? { "mail.send": {} } : {}),
    });
}

const installationFile = (stateDir: string) => path.join(stateDir, "units", "mailer", "installation.json");
const revisionDir = (stateDir: string, revisionId: string) =>
    path.join(stateDir, "units", "mailer", "revisions", revisionId);

function open(stateDir: string) {
    const gate = new WycoGate({
        store: new DiskUnitStore(stateDir),
        audit: new AuditLog(path.join(stateDir, "audit.jsonl")),
    });
    const register = (id: string, over: Partial<CapabilityDescriptor>, invoker: () => Promise<unknown>) =>
        gate.registry.register(
            {
                id,
                server_id: "mail",
                description: "",
                shape: "request",
                labels: [],
                effect: "none",
                input_schema: { type: "object", properties: { to: { type: "string" } }, additionalProperties: false },
                output_schema: { type: "array", items: { type: "string" } },
                tiers: { count: { reduce: "count" }, full: { reduce: "full" } },
                tier_order: ["count", "full"],
                attested: true,
                ...over,
            },
            invoker,
        );
    const read = async () => [SECRET];
    register("mail.read", {}, read);
    register("mail.private", { labels: ["sensitive"] }, read);
    register("mail.watch", { shape: "stream" }, read);
    register("mail.send", { effect: "destructive" }, async () => {
        throw new Error(SECRET);
    });
    gate.hydrateFromStore();

    const install = (version: Version) =>
        installUnits(gate, { mailer: manifestOf(version) }, version.code).mailer!.revision;
    const call = (capabilityId: string, input: unknown = {}) =>
        gate.calls.invokeAsUnit({ sessionId: gate.calls.openSession("mailer").id, capabilityId, input });
    const last = (): DecisionRecord => gate.audit.list().at(-1)!;
    const origins = () =>
        Object.fromEntries(
            gate.accessOrigins("mailer").map((o) => [o.capability_id, o.granted_by?.number ?? null]),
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
        install({ reads: "count" });
        assert.deepEqual(origins(), { "mail.read": 1 });
        install({ reads: "count", code: "new code" });
        assert.deepEqual(origins(), { "mail.read": 1 });
        install({ reads: "count", sends: true });
        assert.deepEqual(origins(), { "mail.read": 1, "mail.send": 3 });
        install({ reads: "full", sends: true });
        assert.deepEqual(origins(), { "mail.read": 4, "mail.send": 3 });
        install({ reads: "count", sends: true });
        assert.deepEqual(origins(), { "mail.read": 4, "mail.send": 3 }, "narrowing grants nothing");
    });

    it("starts again when access was given up and then asked for again", (t) => {
        const { install, origins } = setup(t);
        install({ reads: "count" });
        install({});
        assert.deepEqual(origins(), {});
        install({ reads: "count" });
        assert.deepEqual(origins(), { "mail.read": 3 });
    });

    it("saves it with the decision", (t) => {
        const { stateDir, gate, install } = setup(t);
        const first = install({ reads: "count" });
        const second = install({ reads: "count", sends: true });
        const third = install({ reads: "count", sends: true, code: "new code" });
        const { revision: declined } = submit(gate, { mailer: manifestOf({ reads: "full" }) }).mailer!;
        gate.declineUpdate("mailer");

        const { decisions } = JSON.parse(fs.readFileSync(installationFile(stateDir), "utf8"));
        const grant = (capability_id: string, { id, number }: typeof first) => ({
            capability_id,
            revision_id: id,
            revision_number: number,
        });
        const both = [grant("mail.read", first), grant("mail.send", second)];
        assert.deepEqual(decisions[first.id].access_from, [grant("mail.read", first)]);
        assert.deepEqual(decisions[second.id].access_from, both);
        assert.equal(decisions[third.id].by, "policy");
        assert.deepEqual(decisions[third.id].access_from, both);
        assert.equal(decisions[declined.id].outcome, "declined");
        assert.equal("access_from" in decisions[declined.id], false);

        // The shell asks for it separately
        for (const { decision } of [...gate.listRevisions("mailer"), gate.accessOrigins("mailer")[0].granted_by!]) {
            assert.deepEqual(Object.keys(decision!), ["outcome", "by", "at"]);
        }
    });

    it("still knows it when the older update is damaged or gone, or a source is not connected", async (t) => {
        const { stateDir, install } = setup(t);
        const first = install({ reads: "count" });
        install({ reads: "count", code: "new code" });
        const dir = revisionDir(stateDir, first.id);
        const damage: Record<string, () => void> = {
            intact: () => {},
            changed: () => fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifestOf({ reads: "full" }))),
            gone: () => fs.rmSync(dir, { recursive: true }),
        };

        for (const [name, harm] of Object.entries(damage)) {
            harm();
            const disconnected = new WycoGate({ store: new DiskUnitStore(stateDir) });
            disconnected.hydrateFromStore();
            for (const gate of [open(stateDir).gate, disconnected]) {
                const [{ granted_by: from }] = gate.accessOrigins("mailer");
                assert.deepEqual([from?.id, from?.number, from?.decision?.by], [first.id, 1, "user"], name);
            }
        }

        // Records of calls name it too, and so does whatever comes next
        const { install: update, call, last, origins } = open(stateDir);
        update({ reads: "count", sends: true });
        assert.deepEqual(origins(), { "mail.read": 1, "mail.send": 3 });
        await call("mail.read");
        assert.equal(last().trace?.access_from?.revision_id, first.id);
    });

    it("answers the same after a restart", (t) => {
        const { stateDir, install } = setup(t);
        install({ reads: "count" });
        install({ reads: "full" });
        install({ reads: "full", code: "new code" });
        const [access] = open(stateDir).gate.accessOrigins("mailer");
        assert.equal(access.granted_by?.number, 2);
        assert.equal(access.granted_by?.decision?.by, "user");
    });

    it("uses the same rules as asking does", (t) => {
        const { install, origins } = setup(t);
        install({ reads: "count" });
        install({ reads: "count", limit: 5 });
        assert.deepEqual(origins(), { "mail.read": 1 });
        install({ reads: "count" });
        assert.deepEqual(origins(), { "mail.read": 3 });
    });
});

describe("Tracing records to a revision (M7)", () => {
    it("links installing, starting, calls and refusals to the version", async (t) => {
        const { gate, install, call } = setup(t);
        const revision = install({ reads: "count", limit: 1 });
        await call("mail.read");
        await call("mail.read");
        await call("mail.send");
        await call("mail.read", { unknown: SECRET });

        const records = gate.audit.list();
        for (const { trace } of records) {
            assert.equal(trace?.revision_id, revision.id);
            assert.equal(trace?.installation_id, revision.installation_id);
        }
        const shown = records
            .filter(({ action }) => action !== "start")
            .map((r) => [r.action, r.outcome, r.details?.reason]);
        assert.deepEqual(shown, [
            ["approve_manifest", "granted", undefined],
            ["invoke:mail.read", "granted", undefined],
            ["invoke:mail.read", "denied", "rate_limited"],
            ["invoke:mail.send", "denied", "not_granted"],
            ["invoke:mail.read", "denied", "invalid_input"],
        ]);
        assert.equal(records.filter(({ action }) => action === "start").length, 4);
    });

    it("records refusals of streams too", async (t) => {
        const { gate, install, last } = setup(t);
        install({ reads: "count" });
        const sessionId = gate.calls.openSession("mailer").id;
        gate.calls.callAsUnit({ sessionId, capabilityId: "mail.watch", input: {} });
        assert.equal(last().action, "stream:mail.watch");
        assert.equal(last().outcome, "denied");
    });

    it("traces what the user answered to the version that asked", async (t) => {
        const { gate, install, call, last } = setup(t);
        install({ reads: "count", sends: true });
        const asking = install({ reads: "count", sends: true, code: "new code" });
        const { request_id: id } = await call("mail.send", { to: SECRET });
        await gate.decideRequest(id!, "confirmation", "decline");
        assert.equal(last().action, "confirm:mail.send");
        assert.equal(last().trace?.revision_id, asking.id);
        assert.equal(last().trace?.access_from?.revision_number, 1);
    });

    it("names the user who answered a call, and who had asked to make it", async (t) => {
        const { gate, install, call } = setup(t);
        install({ reads: "count", sends: true });
        const answers = () =>
            gate.audit
                .list()
                .filter(({ action }) => /^(confirm|release|invoke):/.test(action))
                .map((r) => [r.action, r.actor, r.requested_by?.actor, r.requested_by?.actor_id]);

        const { request_id: byUnit } = await call("mail.send", { to: SECRET });
        await gate.decideRequest(byUnit!, "confirmation", "decline");
        assert.deepEqual(answers(), [["confirm:mail.send", "user", "unit", "mailer"]]);

        const { request_id: byAgent } = await gate.calls.invokeAsAgent({
            capabilityId: "mail.private",
            tier: "full",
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
        const sessionId = gate.calls.openSession("mailer").id;
        const send = (confirmationId?: string) =>
            gate.calls.invokeAsUnit({ sessionId, capabilityId: "mail.send", input: {}, confirmationId });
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
        const { revision } = submit(gate, { mailer: manifestOf({ reads: "full" }) }).mailer!;
        const altered = JSON.stringify({ source: "y", bundle: "y" });
        fs.writeFileSync(path.join(revisionDir(stateDir, revision.id), "code.json"), altered);

        assert.throws(() => gate.approveUnit("mailer"));
        assert.equal(last().action, "activate_revision:mailer");
        assert.equal(last().outcome, "denied");
        assert.equal(last().trace?.revision_id, revision.id);
        assert.equal(last().actor, "policy", "wyco refused it, although the user had allowed it");
        assert.deepEqual(last().details, { by: "user", reason: "CORRUPT" });
        assert.equal(gate.getUnit("mailer")!.active?.id, first.id);
    });

    it("records nothing for a session that was refused", (t) => {
        const { gate, install } = setup(t);
        install({});
        const before = gate.audit.list().length;
        assert.throws(() => gate.calls.openSession("mailer", "old key"), SessionError);
        assert.equal(gate.audit.list().length, before);
    });
});

describe("Keeping the log across restarts (M7)", () => {
    const entry = { actor: "unit" as const, actor_id: "a", purpose: "p", outcome: "granted" as const };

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
