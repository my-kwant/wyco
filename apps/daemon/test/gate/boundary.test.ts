import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
    ApprovalBroker,
    AuditLog,
    DaemonAuth,
    DiskAppStore,
    WycoGate,
    createDaemonApp,
} from "../../dist/exports.js";
import { submitStub } from "../helpers.ts";

type Json = Record<string, any>;

function setup(opts: { stateDir?: string; now?: () => number } = {}) {
    const calls: Array<{ id: string; input: unknown }> = [];
    const gate = new WycoGate({
        approvals: new ApprovalBroker({ now: opts.now }),
        ...(opts.stateDir
            ? {
                  store: new DiskAppStore(opts.stateDir),
                  audit: new AuditLog(path.join(opts.stateDir, "audit.jsonl")),
              }
            : {}),
    });
    const register = (
        id: string,
        labels: Array<"sensitive" | "untrusted" | "external">,
        effect: "none" | "mutating" | "destructive",
        result: () => unknown,
    ) =>
        gate.registry.register(
            {
                id,
                server_id: "t",
                description: "",
                shape: "request",
                labels,
                effect,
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
    register("t.read", ["sensitive"], "none", () => ({ secret: `PRIVATE_${++n}` }));
    register("t.broken", ["sensitive"], "none", () => {
        throw new Error("cannot open PRIVATE_PATH");
    });
    register("t.send", ["external"], "mutating", () => ({ sent: true }));
    register("t.lookup", ["sensitive", "external"], "none", () => ({ secret: "PRIVATE_LOOKUP" }));
    register("t.wipe", [], "destructive", () => ({ ok: true }));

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

const manifest = (caps: string[]) => ({
    id: "app",
    name: "App",
    version: "1",
    purpose: "test",
    capabilities: caps.map((id) => ({ id })),
    components: {
        view: { entry: "view.tsx", runtime: "browser_iframe", allowed_capabilities: caps },
    },
});

describe("M6.5 forged approval", () => {
    it("requires the shell role for every route that decides or reads runtime data", async () => {
        const { agent, shell, client, gate } = setup();
        gate.planApp(manifest([]));
        submitStub(gate, "app");
        const digest = gate.approvalDigest(gate.getApp("app")!);
        const anonymous = client(null);
        const wrong = client("not-a-token");

        const shellOnly: Array<[string, string]> = [
            ["POST", "/apps/app/approve"],
            ["POST", "/apps/app/start"],
            ["POST", "/apps/app/stop"],
            ["GET", "/apps/app/status"],
            ["GET", "/apps/app/view-bundle"],
            ["POST", "/apps/app/sessions"],
            ["DELETE", "/sessions/x"],
            ["GET", "/sessions/x/streams/watcher/sse"],
            ["POST", "/invoke/app"],
            ["POST", "/invoke/app/stream"],
            ["GET", "/requests"],
            ["POST", "/requests/x/decide"],
            ["GET", "/view/json"],
            ["GET", "/events/sse"],
            ["GET", "/audit"],
            ["GET", "/apps/app/access"],
            ["POST", "/shell/pair-code"],
            ["GET", "/some/future/route"],
        ];
        for (const [method, route] of shellOnly) {
            const body = method === "POST" ? { digest } : undefined;
            assert.equal((await anonymous(method, route, body)).status, 401, route);
            assert.equal((await wrong(method, route, body)).status, 401, route);
            assert.equal((await agent(method, route, body)).status, 403, route);
        }
        assert.equal(gate.getApp("app")!.active, null);

        assert.equal((await shell("POST", "/apps/app/approve", { digest })).status, 200);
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
        gate.planApp(manifest([]));
        submitStub(gate, "app");
        const seen = gate.approvalDigest(gate.getApp("app")!);
        gate.planApp(manifest(["t.read"]));
        submitStub(gate, "app");
        assert.equal((await shell("POST", "/apps/app/approve", { digest: seen })).status, 409);
        assert.equal((await shell("POST", "/apps/app/approve", {})).status, 400);
        assert.equal(gate.getApp("app")!.active, null);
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
        gate.planApp(manifest(["t.wipe"]));
        submitStub(gate, "app");
        gate.approveApp("app");
        const session_id = gate.openSession("app", "view").id;
        const invoke = (input: unknown, confirmation_id?: string) =>
            shell("POST", "/invoke/app", {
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
        await shell("POST", `/requests/${id}/decide`, { stage: "confirmation", decision: "approve" });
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

describe("M6.5 no history dependence", () => {
    it("decides the same way for any session label, after reads and after a restart", async () => {
        const first = setup();
        const second = setup();
        for (const { agent } of [first, second]) {
            for (const session_id of ["a", "b", undefined]) {
                for (const capability_id of ["t.read", "t.send", "t.read"]) {
                    const res = await agent("POST", "/invoke/agent", { capability_id, session_id });
                    assert.equal(res.json.status, "awaiting_approval");
                }
            }
        }
    });
});

describe("M6.5 props steering and audit contents", () => {
    it("holds props for privileged apps and keeps every value out of audit.jsonl", async () => {
        const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-audit-"));
        try {
            const { agent, shell, gate } = setup({ stateDir });
            gate.planApp(manifest(["t.read"]));
            submitStub(gate, "app");
            gate.approveApp("app");

            const res = await agent("POST", "/apps/app/open", { props: { q: "PRIVATE_PROP" } });
            assert.equal(res.status, 202);
            assert.deepEqual(gate.getApp("app")!.props, {});
            await shell("POST", `/requests/${res.json.request_id}/decide`, {
                stage: "confirmation",
                decision: "approve",
            });
            assert.deepEqual(gate.getApp("app")!.props, { q: "PRIVATE_PROP" });

            const read = await agent("POST", "/invoke/agent", { capability_id: "t.read" });
            await shell("POST", `/requests/${read.json.request_id}/decide`, {
                stage: "release",
                decision: "approve",
            });
            await agent("POST", `/requests/${read.json.request_id}/collect`, {});
            await agent("POST", "/invoke/agent", { capability_id: "t.broken" });
            gate.checkNotify("app", "alert");

            const audit = fs.readFileSync(path.join(stateDir, "audit.jsonl"), "utf8");
            assert.match(audit, /release:t\.read/);
            assert.match(audit, /update_props:app/);
            assert.doesNotMatch(audit, /PRIVATE/);
        } finally {
            fs.rmSync(stateDir, { recursive: true, force: true });
        }
    });

    it("keeps a pending escalation visible after a restart", () => {
        const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-restart-"));
        try {
            const { gate } = setup({ stateDir });
            gate.planApp(manifest([]));
            submitStub(gate, "app");
            gate.approveApp("app");
            gate.planApp(manifest(["t.read"]));
            submitStub(gate, "app");

            const restarted = setup({ stateDir }).gate;
            restarted.hydrateFromStore();
            const app = restarted.getApp("app")!;
            assert.deepEqual(app.active!.manifest.capabilities, []);
            assert.ok(app.waiting!.reasons.some((r) => r.includes("t.read")));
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
            if (previous === undefined) delete process.env.WYCO_WEB_UI_DIST;
            else process.env.WYCO_WEB_UI_DIST = previous;
            fs.rmSync(dist, { recursive: true, force: true });
        }
    });
});

describe("app listing", () => {
    it("is short for agents and complete for the shell", async () => {
        const { gate, agent, shell } = setup();
        gate.planApp({
            id: "a1",
            name: "Reader",
            version: "1.0.0",
            purpose: "Read",
            capabilities: [{ id: "t.read", tier: "full" }],
            components: {
                view: {
                    entry: "view.tsx",
                    runtime: "browser_iframe",
                    allowed_capabilities: ["t.read"],
                    props_schema: { type: "object" },
                },
            },
        });
        submitStub(gate, "a1");
        const expected = {
            id: "a1",
            name: "Reader",
            version: "1.0.0",
            purpose: "Read",
            lifecycle: "planned",
            capabilities: [{ id: "t.read", tier: "full" }],
            components: ["view"],
            props_schema: { type: "object" },
        };
        const list = async (as: typeof agent) => (await as("GET", "/apps")).json.apps;
        assert.deepEqual(await list(agent), [{ ...expected, awaiting_approval: true }]);

        const [full] = await list(shell);
        assert.equal(full.approved_manifest, null);
        assert.ok(full.manifest.components.view);
        gate.approveApp("a1", full.approval_digest);
        assert.deepEqual(await list(agent), [{ ...expected, lifecycle: "approved" }]);
    });
});
