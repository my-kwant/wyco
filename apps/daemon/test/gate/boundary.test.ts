import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { AsksWhen } from "@wyco/core";
import {
    ApprovalBroker,
    AuditLog,
    DaemonAuth,
    DiskUnitStore,
    WycoGate,
    createDaemonApp,
} from "../../dist/exports.js";
import { install, submit, view } from "../helpers.ts";

type Json = Record<string, any>;

function setup(opts: { stateDir?: string; now?: () => number } = {}) {
    const calls: Array<{ id: string; input: unknown }> = [];
    const gate = new WycoGate({
        approvals: new ApprovalBroker({ now: opts.now }),
        ...(opts.stateDir
            ? {
                  store: new DiskUnitStore(opts.stateDir),
                  audit: new AuditLog(path.join(opts.stateDir, "audit.jsonl")),
              }
            : {}),
    });
    const register = (
        id: string,
        labels: Array<"sensitive" | "untrusted" | "external">,
        asksWhen: AsksWhen | null,
        result: () => unknown,
    ) =>
        gate.registry.register(
            {
                id,
                server_id: "t",
                description: "",
                labels,
                ...(asksWhen ? { shape: "action", asks_when: asksWhen } : { shape: "request" }),
                input_schema: { type: "object" },
                output_schema: {},
                tiers: { full: { reduce: "full" } },
                tier_order: ["full"],
                attested: true,
            },
            async (input) => {
                calls.push({ id, input });
                return result();
            },
        );
    let n = 0;
    register("t.plain", [], null, () => ({ ok: true }));
    register("t.read", ["sensitive"], null, () => ({ secret: `PRIVATE_${++n}` }));
    register("t.broken", ["sensitive"], null, () => {
        throw new Error("cannot open PRIVATE_PATH");
    });
    register("t.send", ["external"], "tainted", () => ({ sent: true }));
    register("t.lookup", ["sensitive", "external"], null, () => ({ secret: "PRIVATE_LOOKUP" }));
    register("t.wipe", [], "always", () => ({ ok: true }));

    const auth = new DaemonAuth({ now: opts.now });
    const app = createDaemonApp(gate, undefined, { auth });
    const client = (token: string | null, extra: Record<string, string> = {}) =>
        async (method: string, route: string, body?: unknown) => {
            const res = await app.request(route, {
                method,
                headers: {
                    "Content-Type": "application/json",
                    ...(token ? { Authorization: `Bearer ${token}` } : {}),
                    ...extra,
                },
                ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            });
            const text = await res.text();
            let json: Json = {};
            try {
                json = JSON.parse(text) as Json;
            } catch {
                // non-JSON response
            }
            return { status: res.status, text, json, headers: res.headers };
        };
    return {
        gate,
        auth,
        app,
        calls,
        client,
        agent: client(auth.agentToken),
        shell: client(auth.shellToken),
    };
}

const unitUsing = (...ids: string[]) => ({ board: view(Object.fromEntries(ids.map((id) => [id, {}]))) });

describe("M6.5 forged approval", () => {
    it("requires the shell role for every route that decides or reads runtime data", async () => {
        const { agent, shell, client, gate } = setup();
        submit(gate, unitUsing());
        const digest = gate.approvalDigest(gate.getUnit("board")!);
        const anonymous = client(null);
        const wrong = client("not-a-token");

        const shellOnly: Array<[string, string]> = [
            ["POST", "/units/board/approve"],
            ["POST", "/units/board/start"],
            ["POST", "/units/board/stop"],
            ["GET", "/units/board/status"],
            ["GET", "/units/board/view-bundle"],
            ["POST", "/units/board/sessions"],
            ["DELETE", "/sessions/x"],
            ["POST", "/sessions/x/press"],
            ["POST", "/invoke/unit"],
            ["POST", "/invoke/unit/stream"],
            ["DELETE", "/invoke/unit/stream/x"],
            ["GET", "/requests"],
            ["POST", "/requests/x/decide"],
            ["GET", "/view/json"],
            ["GET", "/events/sse"],
            ["GET", "/audit"],
            ["GET", "/units/board/access"],
            ["POST", "/units/board/decline"],
            ["POST", "/units/board/questions"],
            ["GET", "/units/board/waiting-code"],
            ["DELETE", "/units/board"],
            ["POST", "/shell/pair-code"],
            ["GET", "/some/future/route"],
        ];
        for (const [method, route] of shellOnly) {
            const body = method === "POST" ? { digest } : undefined;
            assert.equal((await anonymous(method, route, body)).status, 401, route);
            assert.equal((await wrong(method, route, body)).status, 401, route);
            assert.equal((await agent(method, route, body)).status, 403, route);
        }
        assert.equal(gate.getUnit("board")!.active, null);

        assert.equal((await shell("POST", "/units/board/approve", { digest })).status, 200);
    });

    it("rejects foreign origins and rebound hosts even with shell credentials", async () => {
        const { client, auth } = setup();
        const send = (extra: Record<string, string>) =>
            client(auth.shellToken, extra)("GET", "/requests");
        const host = "127.0.0.1:3000";

        assert.equal((await send({ Host: host, Origin: `http://${host}` })).status, 200);
        assert.equal((await send({ Host: host, Origin: "https://evil.example" })).status, 403);
        assert.equal((await send({ Host: host, Origin: "http://127.0.0.1:9999" })).status, 403);
        assert.equal((await send({ Host: host, Origin: "null" })).status, 403);
        assert.equal((await send({ Host: "evil.example" })).status, 403);
        const ok = await send({ Host: host });
        assert.equal(ok.headers.get("access-control-allow-origin"), null);
    });

    it("rejects an approval when the plan changed after it was displayed", async () => {
        const { shell, gate } = setup();
        submit(gate, unitUsing());
        const seen = gate.approvalDigest(gate.getUnit("board")!);
        submit(gate, unitUsing("t.read"));
        assert.equal((await shell("POST", "/units/board/approve", { digest: seen })).status, 409);
        assert.equal((await shell("POST", "/units/board/approve", {})).status, 400);
        assert.equal(gate.getUnit("board")!.active, null);
    });

    it("pairs a browser once per code and keeps it paired across restarts", async () => {
        const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-auth-"));
        try {
            let now = 1_000;
            const auth = new DaemonAuth({ stateDir, now: () => now });
            const app = createDaemonApp(new WycoGate(), undefined, { auth });
            const pair = (code: string) =>
                app.request("/shell/pair", { method: "POST", body: JSON.stringify({ code }) });

            const code = auth.createPairCode();
            const first = await pair(code);
            assert.equal(first.status, 200);
            const cookie = first.headers.get("set-cookie")!;
            assert.match(cookie, /HttpOnly/);
            assert.match(cookie, /SameSite=Strict/);
            assert.equal((await pair(code)).status, 401);

            const stale = auth.createPairCode();
            now += 5 * 60 * 1000;
            assert.equal((await pair(stale)).status, 401);

            const token = /wyco_shell=([^;]+)/.exec(cookie)![1];
            const restarted = new DaemonAuth({ stateDir, now: () => now });
            assert.equal(restarted.identify(undefined, token), "shell");
            assert.equal(restarted.agentToken, auth.agentToken);
            assert.notEqual(restarted.shellToken, auth.shellToken);
            // A bad explicit credential never falls back to the cookie
            assert.equal(restarted.identify("Bearer nope", token), null);

            for (const f of ["agent-token", "shell-token", "shell-sessions.json"]) {
                assert.equal(fs.statSync(path.join(stateDir, f)).mode & 0o777, 0o600, f);
            }
            assert.ok(
                !fs.readFileSync(path.join(stateDir, "shell-sessions.json"), "utf8").includes(token),
            );
        } finally {
            fs.rmSync(stateDir, { recursive: true, force: true });
        }
    });
});

describe("M6.5 self-asserted confirmation", () => {
    it("ignores caller-supplied confirmation on agent calls and runs only the approved input", async () => {
        const { agent, shell, calls } = setup();
        const res = await agent("POST", "/invoke/agent", {
            capability_id: "t.send",
            input: { to: "alice" },
            confirmed: "typed_confirm",
        });
        assert.equal(res.status, 202);
        assert.equal(res.json.status, "awaiting_approval");
        assert.equal(calls.length, 0);

        const id = res.json.request_id as string;
        const approve = { stage: "confirmation", decision: "approve" };
        assert.equal((await shell("POST", `/requests/${id}/decide`, approve)).status, 200);
        assert.deepEqual(calls, [{ id: "t.send", input: { to: "alice" } }]);
        assert.equal((await shell("POST", `/requests/${id}/decide`, approve)).status, 409);
        assert.equal(calls.length, 1);
    });

    it("binds a view confirmation to one exact call", async () => {
        const { shell, gate, calls } = setup();
        install(gate, unitUsing("t.wipe"));
        const session_id = gate.calls.openSession("board").id;
        const invoke = (input: unknown, confirmation_id?: string) =>
            shell("POST", "/invoke/unit", {
                session_id,
                capability_id: "t.wipe",
                input,
                confirmation_id,
                confirmed: "typed_confirm",
            });

        const first = await invoke({ disk: 1 });
        assert.equal(first.json.status, "awaiting_approval");
        const id = first.json.request_id as string;

        assert.equal((await invoke({ disk: 1 }, id)).json.status, "awaiting_approval", "undecided");
        const approve = { stage: "confirmation", decision: "approve" };
        await shell("POST", `/requests/${id}/decide`, approve);
        assert.equal((await invoke({ disk: 1 }, id)).json.status, "awaiting_approval", "nothing typed");
        await shell("POST", `/requests/${id}/decide`, { ...approve, typed: "t.wipe" });
        assert.equal((await invoke({ disk: 2 }, id)).json.status, "awaiting_approval", "other input");
        assert.equal((await invoke({ disk: 1 }, id)).json.status, "ok");
        assert.equal((await invoke({ disk: 1 }, id)).json.status, "awaiting_approval", "reused");
        assert.deepEqual(calls, [{ id: "t.wipe", input: { disk: 1 } }]);
    });

    it("checks typed confirmation in the daemon", async () => {
        const { agent, shell, calls } = setup();
        const id = (await agent("POST", "/invoke/agent", { capability_id: "t.wipe" })).json.request_id;
        const decide = (typed?: string) =>
            shell("POST", `/requests/${id}/decide`, { stage: "confirmation", decision: "approve", typed });
        assert.equal((await decide()).status, 409);
        assert.equal((await decide("yes")).status, 409);
        assert.equal(calls.length, 0);
        assert.equal((await decide("t.wipe")).status, 200);
        assert.equal(calls.length, 1);
    });
});

describe("M6.5 release requests", () => {
    it("gives an agent only a request id, then the previewed payload once", async () => {
        const { agent, shell, calls } = setup();
        const res = await agent("POST", "/invoke/agent", { capability_id: "t.read", purpose: "why" });
        assert.equal(res.status, 202);
        assert.doesNotMatch(res.text, /PRIVATE/);
        const id = res.json.request_id as string;

        const pending = await agent("POST", `/requests/${id}/collect`, {});
        assert.deepEqual(pending.json, { status: "pending" });

        const shown = (await shell("GET", "/requests")).json.requests[0] as Json;
        assert.deepEqual(shown.payload.value, { secret: "PRIVATE_1" });

        await shell("POST", `/requests/${id}/decide`, { stage: "release", decision: "approve" });
        const got = await agent("POST", `/requests/${id}/collect`, {});
        assert.deepEqual(got.json.signal, shown.payload);
        assert.equal(calls.length, 1, "never re-run between preview and collection");

        assert.doesNotMatch((await agent("POST", `/requests/${id}/collect`, {})).text, /PRIVATE/);
    });

    it("asks twice when a call is both external and sensitive", async () => {
        const { agent, shell, calls } = setup();
        const id = (await agent("POST", "/invoke/agent", { capability_id: "t.lookup" })).json
            .request_id as string;
        const decide = (stage: string) =>
            shell("POST", `/requests/${id}/decide`, { stage, decision: "approve" });

        assert.equal((await decide("release")).status, 409);
        assert.equal(calls.length, 0);
        assert.equal((await decide("confirmation")).json.status, "awaiting_release");
        // A double click on the first decision must not answer the second, unseen one
        assert.equal((await decide("confirmation")).status, 409);
        assert.deepEqual((await agent("POST", `/requests/${id}/collect`, {})).json, {
            status: "pending",
        });
        await decide("release");
        assert.match((await agent("POST", `/requests/${id}/collect`, {})).text, /PRIVATE_LOOKUP/);
    });

    it("returns no payload or upstream error text when declined, expired or failed", async () => {
        let now = 1_000;
        const { agent, shell } = setup({ now: () => now });
        const start = async () =>
            (await agent("POST", "/invoke/agent", { capability_id: "t.read" })).json.request_id as string;

        const declined = await start();
        await shell("POST", `/requests/${declined}/decide`, { stage: "release", decision: "decline" });
        assert.deepEqual((await agent("POST", `/requests/${declined}/collect`, {})).json, {
            status: "declined",
        });

        const approvedLate = await start();
        const undecided = await start();
        await shell("POST", `/requests/${approvedLate}/decide`, { stage: "release", decision: "approve" });
        now += 10 * 60 * 1000;
        for (const id of [approvedLate, undecided]) {
            assert.deepEqual((await agent("POST", `/requests/${id}/collect`, {})).json, {
                status: "expired",
            });
        }

        const failed = await agent("POST", "/invoke/agent", { capability_id: "t.broken" });
        assert.equal(failed.json.code, "CALL_FAILED");
        assert.doesNotMatch(failed.text, /PRIVATE/);
        assert.match((await shell("GET", "/requests")).text, /PRIVATE_PATH/);
    });
});

describe("What an agent did before", () => {
    it("changes nothing about what its next call asks", async () => {
        const { agent, shell } = setup();
        const call = async (capability_id: string) =>
            (await agent("POST", "/invoke/agent", { capability_id })).json;
        const before = await Promise.all(["t.plain", "t.read", "t.send"].map(call));

        const { request_id } = before[1]!;
        await shell("POST", `/requests/${request_id}/decide`, { stage: "release", decision: "approve" });
        assert.match((await agent("POST", `/requests/${request_id}/collect`, {})).text, /PRIVATE/);
        const after = await Promise.all(["t.plain", "t.read", "t.send"].map(call));
        const statuses = (answers: Array<Record<string, unknown>>) => answers.map(({ status }) => status);
        assert.deepEqual(statuses(before), ["ok", "awaiting_approval", "awaiting_approval"]);
        assert.deepEqual(statuses(after), statuses(before));
    });
});

describe("M6.5 input steering and audit contents", () => {
    it("holds input that could leave, and keeps every value out of audit.jsonl", async () => {
        const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-audit-"));
        try {
            const { agent, shell, gate } = setup({ stateDir });
            install(gate, unitUsing("t.lookup"));

            const res = await agent("POST", "/units/board/open", { input: { q: "PRIVATE_INPUT" } });
            assert.equal(res.status, 202);
            assert.deepEqual(gate.getUnit("board")!.input, {});
            await shell("POST", `/requests/${res.json.request_id}/decide`, {
                stage: "confirmation",
                decision: "approve",
            });
            assert.deepEqual(gate.getUnit("board")!.input, { q: "PRIVATE_INPUT" });

            const read = await agent("POST", "/invoke/agent", { capability_id: "t.read" });
            await shell("POST", `/requests/${read.json.request_id}/decide`, {
                stage: "release",
                decision: "approve",
            });
            await agent("POST", `/requests/${read.json.request_id}/collect`, {});
            await agent("POST", "/invoke/agent", { capability_id: "t.broken" });

            const audit = fs.readFileSync(path.join(stateDir, "audit.jsonl"), "utf8");
            assert.match(audit, /release:t\.read/);
            assert.match(audit, /update_input:board/);
            assert.doesNotMatch(audit, /PRIVATE/);
        } finally {
            fs.rmSync(stateDir, { recursive: true, force: true });
        }
    });

    it("keeps a pending escalation visible after a restart", () => {
        const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-restart-"));
        try {
            const { gate } = setup({ stateDir });
            install(gate, unitUsing());
            submit(gate, unitUsing("t.read"));

            const restarted = setup({ stateDir }).gate;
            restarted.hydrateFromStore();
            const unit = restarted.getUnit("board")!;
            assert.deepEqual(unit.active!.manifest.uses, {});
            assert.ok(unit.waiting!.reasons.some((r) => r.includes("t.read")));
        } finally {
            fs.rmSync(stateDir, { recursive: true, force: true });
        }
    });
});

describe("M6.5 view egress", () => {
    it("serves the shell with a frame-src policy and without needing a session", async () => {
        const dist = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-ui-"));
        const previous = process.env.WYCO_WEB_UI_DIST;
        try {
            fs.writeFileSync(path.join(dist, "index.html"), "<!doctype html>");
            process.env.WYCO_WEB_UI_DIST = dist;
            const res = await createDaemonApp().request("/");
            assert.equal(res.status, 200);
            assert.match(res.headers.get("content-security-policy") ?? "", /frame-src 'none'/);
        } finally {
            if (previous === undefined) {
                delete process.env.WYCO_WEB_UI_DIST;
            } else {
                process.env.WYCO_WEB_UI_DIST = previous;
            }
            fs.rmSync(dist, { recursive: true, force: true });
        }
    });
});

describe("the list of units", () => {
    it("is short for agents and complete for the shell", async () => {
        const { gate, agent, shell } = setup();
        const input = { type: "object" };
        submit(gate, { reader: view({ "t.read": {} }, { purpose: "Read", input }) });
        const expected = {
            id: "reader",
            purpose: "Read",
            runs: "screen",
            lifecycle: "planned",
            uses: { "t.read": "full" },
            input,
        };
        const list = async (as: typeof agent) => (await as("GET", "/units")).json.units;
        assert.deepEqual(await list(agent), [{ ...expected, awaiting_approval: true }]);

        const [full] = await list(shell);
        assert.equal(full.approved_manifest, null);
        assert.deepEqual(full.decided_with, ["reader"]);
        gate.approveUnit("reader", full.approval_digest);
        assert.deepEqual(await list(agent), [{ ...expected, lifecycle: "approved" }]);
        assert.deepEqual((await list(shell))[0].decided_with, []);
    });
});
