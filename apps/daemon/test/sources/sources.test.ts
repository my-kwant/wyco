import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { firstValueFrom, from } from "rxjs";
import {
    CapabilityRegistry,
    DaemonAuth,
    McpServerManager,
    SecretStore,
    WycoGate,
    createDaemonApp,
    mcpToolToDescriptor,
} from "../../dist/exports.js";
import { submitStub } from "../helpers.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

/** A server that describes its only tool with a number. */
const ODD_TOOL = `
    require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
        const { id } = JSON.parse(line);
        console.log(JSON.stringify({ jsonrpc: "2.0", id, result: { tools: [{ name: "a", description: 5 }] } }));
    });`;

describe("capability sources", () => {
    it("keeps working sources when others fail, and reports why", async () => {
        const registry = new CapabilityRegistry();
        registry.loadConfig({
            servers: {
                broken: { command: ["node", "-e", "console.error('Error: no key'); process.exit(1)"] },
                missing: { command: ["wyco-no-such-command"] },
                odd: { command: ["node", "-e", ODD_TOOL] },
                nas: { command: ["node", path.join(root, "examples/mock-nas/dist/index.js")] },
            },
        });
        const manager = new McpServerManager();
        try {
            const found = await manager.connectAll(registry);
            assert.ok(found.length > 0 && found.every((c) => c.server_id === "nas"));
            const byId = new Map(manager.sources().map((s) => [s.id, s.error]));
            assert.equal(byId.get("nas"), undefined);
            assert.match(byId.get("broken") ?? "", /no key/);
            assert.match(byId.get("missing") ?? "", /could not start/);
            assert.match(byId.get("odd") ?? "", /description/);
        } finally {
            await manager.shutdown();
        }
    });

    it("waits a moment for the last words of a source that ended, but not for long", async () => {
        const failure = async (afterwards: string) => {
            const registry = new CapabilityRegistry();
            registry.loadConfig({ servers: { broken: { command: ["sh", "-c", `(${afterwards}) & exit 1`] } } });
            const manager = new McpServerManager();
            const startedAt = Date.now();
            await manager.connectAll(registry);
            await manager.shutdown();
            return { error: manager.sources()[0].error, ms: Date.now() - startedAt };
        };

        // What it wrote can arrive after it has ended
        assert.match((await failure("sleep 0.15; echo 'Error: no key' >&2")).error ?? "", /no key/);
        // Something it started can go on holding the pipe
        const { error, ms } = await failure("sleep 4");
        assert.match(error ?? "", /exited \(code 1\)/);
        assert.ok(ms < 2500, `${ms} ms`);
    });

    it("shows sources and notifications to the shell only", async () => {
        const auth = new DaemonAuth();
        const app = createDaemonApp(undefined, undefined, {
            auth,
            sources: () => [{ id: "brave", error: "no key" }],
        });
        for (const route of ["/sources", "/notifications"]) {
            const as = (token: string) =>
                app.request(route, { headers: { authorization: `Bearer ${token}` } });
            assert.equal((await as(auth.agentToken)).status, 403);
            assert.equal((await as(auth.shellToken)).status, 200);
            assert.equal((await app.request(route)).status, 401);
        }
    });
});

describe("source keys", () => {
    /** Answers tools/list, or fails tools/call with an error listing its own environment. */
    const server = `
        require("readline").createInterface({ input: process.stdin }).on("line", (l) => {
            const m = JSON.parse(l);
            if (!m.id) return;
            const reply = m.method === "tools/call"
                ? { error: { message: JSON.stringify([Object.keys(process.env), process.env.A_KEY ?? null]) } }
                : { result: { tools: [{ name: "env" }] } };
            console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, ...reply }));
        });`;

    it("gives each source only the keys it lists, and hides their values in errors", async () => {
        const registry = new CapabilityRegistry();
        const command = ["node", "-e", server];
        registry.loadConfig({
            servers: {
                a: { command, private: false, secrets: ["A_KEY"], env: { REGION: "eu" } },
                b: { command, private: false, secrets: ["B_KEY"] },
            },
        });
        process.env.WYCO_TEST_UNRELATED = "x";
        const manager = new McpServerManager();
        try {
            const saved = new Map([["A_KEY", "value-of-a"]]);
            await manager.connectAll(registry, undefined, (name) => saved.get(name));
            const envOf = async (id: string) => {
                try {
                    await firstValueFrom(from(registry.get(id)!.invoker!({})));
                } catch (err) {
                    return JSON.parse((err as Error).message) as [string[], string | null];
                }
                throw new Error("expected an error");
            };
            const [a, aValue] = await envOf("a.env");
            assert.ok(["A_KEY", "REGION", "PATH"].every((n) => a.includes(n)));
            assert.ok(!a.includes("WYCO_TEST_UNRELATED"));
            assert.equal(aValue, "[key]");
            const [b] = await envOf("b.env");
            assert.ok(!b.includes("A_KEY") && !b.includes("REGION"));
            assert.deepEqual(manager.sources(), [{ id: "a" }, { id: "b", missing_secrets: ["B_KEY"] }]);
        } finally {
            delete process.env.WYCO_TEST_UNRELATED;
            await manager.shutdown();
        }
    });

    it("follows references in a source's schemas", () => {
        const count = { type: "integer", minimum: 0 };
        const tree = { type: "object", properties: { label: {}, child: { $ref: "#/$defs/Tree" } } };
        const cap = mcpToolToDescriptor("s", {
            name: "get",
            inputSchema: { type: "object", properties: { a: count, b: { $ref: "#/properties/a", description: "B" } } },
            outputSchema: {
                type: "object",
                properties: { "x/y": count, z: { $ref: "#/properties/x~1y" }, tree: { $ref: "#/$defs/Tree" }, lost: { $ref: "#/$defs/None" } },
                $defs: { Tree: tree },
            },
        });
        assert.deepEqual(cap.input_schema.properties, { a: count, b: { ...count, description: "B" } });
        const same = { type: "object", properties: { label: {}, child: {} } };
        assert.deepEqual(cap.output_schema, {
            type: "object",
            properties: { "x/y": count, z: count, tree: same, lost: {} },
        });

        const defs: Record<string, object> = { d0: count };
        for (let i = 1; i < 40; i++) {
            const $ref = `#/$defs/d${i - 1}`;
            defs[`d${i}`] = { type: "object", properties: { a: { $ref }, b: { $ref } } };
        }
        const outputSchema = { $ref: "#/$defs/d39", $defs: defs };
        const huge = mcpToolToDescriptor("s", { name: "huge", outputSchema }).output_schema;
        assert.ok(JSON.stringify(huge).length < 3_000_000);
    });

    it("treats a tool that reports an error as a failure, not as a value", async () => {
        const registry = new CapabilityRegistry();
        const failing = `
            require("readline").createInterface({ input: process.stdin }).on("line", (l) => {
                const m = JSON.parse(l);
                if (!m.id) {
                    return;
                }

                let result = { tools: [{ name: "get" }] };
                if (m.method === "tools/call") {
                    const text = "No such project " + process.env.F_KEY;
                    result = { isError: true, content: [{ type: "text", text }] };
                }
                console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
            });`;
        registry.loadConfig({ servers: { f: { command: ["node", "-e", failing], secrets: ["F_KEY"] } } });
        const manager = new McpServerManager();
        try {
            await manager.connectAll(registry, undefined, () => "value-of-f");
            await assert.rejects(firstValueFrom(from(registry.get("f.get")!.invoker!({}))), {
                message: "No such project [key]",
            });
        } finally {
            await manager.shutdown();
        }
    });

    it("saves keys privately and never prints or accepts them as arguments", () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-secrets-"));
        const run = (args: string[], input = "") =>
            spawnSync("node", [path.join(root, "apps/daemon/dist/secret.js"), ...args], {
                input,
                encoding: "utf8",
                env: { ...process.env, WYCO_STATE_DIR: dir },
            });
        try {
            const saved = run(["A_KEY"], "value-of-a\n");
            assert.equal(saved.status, 0);
            assert.equal(new SecretStore(dir).get("A_KEY"), "value-of-a");
            assert.equal(fs.statSync(path.join(dir, "secrets.json")).mode & 0o777, 0o600);
            const list = run([]);
            assert.equal(list.stdout.trim(), "A_KEY");
            assert.ok(!(saved.stdout + saved.stderr).includes("value-of-a"));

            for (const args of [["B_KEY", "value-of-b"], ["B_KEY=value-of-b"]]) {
                const refused = run(args);
                assert.equal(refused.status, 1);
                assert.ok(!refused.stderr.includes("value-of-b"));
            }
            assert.equal(run(["B_KEY"], "\n").status, 1);
            assert.equal(run(["--remove", "A_KEY"]).status, 0);
            assert.deepEqual(new SecretStore(dir).names(), []);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe("ordinary MCP servers", () => {
    /** The body answers one message `m` with `answer(result)`. It can also use `send` and `file`. */
    async function connect(t: TestContext, body: string, settings: object = {}) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-server-"));
        const file = path.join(dir, "log");
        const server = `
            const fs = require("node:fs");
            const file = ${JSON.stringify(file)};
            const log = (line) => fs.appendFileSync(file, line + "\\n");
            const starts = () => fs.readFileSync(file, "utf8").split("\\n").filter((l) => l === "start").length;
            log("start");
            const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
            const text = (...parts) => ({ content: parts.map((text) => ({ type: "text", text })) });
            const list = (...names) => ({ tools: names.map((name) => ({ name })) });
            require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
                const m = JSON.parse(line);
                const answer = (result) => send({ id: m.id, result });
                if (m.method === "initialize") return answer({});
                ${body}
            });`;

        const registry = new CapabilityRegistry();
        registry.loadConfig({ servers: { s: { command: ["node", "-e", server], ...settings } } });
        const manager = new McpServerManager();
        t.after(async () => {
            await manager.shutdown();
            fs.rmSync(dir, { recursive: true, force: true });
        });
        t.mock.method(console, "error", () => {});

        const found = await manager.connectAll(registry, undefined, () => "value-of-a-key");
        const call = (tool: string) => firstValueFrom(from(registry.get(`s.${tool}`)!.invoker!({})));
        const log = () => fs.readFileSync(file, "utf8").trim().split("\n");
        return { manager, registry, call, log, names: found.map((cap) => cap.id) };
    }

    it("lists the tools on every page", async (t) => {
        const { names } = await connect(
            t,
            `const page = Number(m.params?.cursor ?? 1);
             if (m.method === "tools/list") {
                 answer({ ...list("tool" + page), ...(page < 3 ? { nextCursor: String(page + 1) } : {}) });
             }`,
        );
        assert.deepEqual(names, ["s.tool1", "s.tool2", "s.tool3"]);
    });

    it("passes on every part of an answer", async (t) => {
        const { call } = await connect(
            t,
            `if (m.method === "tools/list") return answer(list("one", "many", "none", "mixed", "fails"));
             const image = { type: "image", data: "", mimeType: "image/png" };
             const answers = {
                 one: text('{"n":1}'),
                 many: text('{"n":1}', "two"),
                 none: text(),
                 mixed: { content: [...text("a picture").content, image] },
                 fails: { ...text("It failed.", "No such file"), isError: true },
             };
             if (m.method === "tools/call") answer(answers[m.params.name]);`,
        );
        assert.deepEqual(await call("one"), { n: 1 });
        assert.deepEqual(await call("many"), [{ n: 1 }, "two"]);
        assert.deepEqual(await call("none"), []);
        assert.deepEqual(await call("mixed"), ["a picture", { type: "image", data: "", mimeType: "image/png" }]);
        await assert.rejects(call("fails"), { message: "It failed.\nNo such file" });
    });

    it("can hear from a server what is no message, and texts with any line break", async (t) => {
        const { call } = await connect(
            t,
            `if (m.method === "tools/list") return answer(list("get"));
             process.stdout.write("null\\n5\\nready\\n");
             if (m.method === "tools/call") answer(text("one\\u2028two"));`,
        );
        assert.equal(await call("get"), "one\u2028two");
    });

    it("survives an error whose message is no text, where it would hide a key", async (t) => {
        const { call } = await connect(
            t,
            `if (m.method === "tools/list") return answer(list("get"));
             if (m.method === "tools/call") send({ id: m.id, error: { message: { detail: "no" } } });`,
            { secrets: ["A_KEY"] },
        );
        await assert.rejects(call("get"), { message: "MCP RPC error" });
    });

    it("answers a server's own questions, also when their numbers match a call", async (t) => {
        const { call } = await connect(
            t,
            `if (m.method === "tools/list") return answer(list("get"));
             if (m.method === "tools/call") {
                 globalThis.call = m.id;
                 send({ id: m.id, method: "ping" });
                 send({ id: "r", method: "roots/list" });
             }
             if (m.id === "r") {
                 send({ id: globalThis.call, result: text(JSON.stringify([globalThis.pong, m.error.code])) });
             } else if (!m.method) {
                 globalThis.pong = m.result;
             }`,
        );
        assert.deepEqual(await call("get"), [{}, -32601]);
    });

    const CRASHES = `
        if (m.method !== "tools/call") return;
        log(m.params.name);
        if (m.params.name === "crash") {
            console.error("Error: an old one");
            console.error("out of memory");
            return setTimeout(() => process.exit(1), 50);
        }
        answer(text("fine"));`;

    it("starts a stopped server again at the next call, and never repeats the lost one", async (t) => {
        const { manager, call, log } = await connect(
            t,
            `if (m.method === "tools/list") return answer(list("crash", "get"));` + CRASHES,
        );
        await assert.rejects(call("crash"));
        assert.equal(manager.sources()[0].stopped, "exited (code 1): out of memory");

        assert.deepEqual(await Promise.all([call("get"), call("get")]), ["fine", "fine"]);
        assert.equal(manager.sources()[0].stopped, undefined);
        const all = ["start", "crash", "start", "get", "get"];
        assert.deepEqual(log(), all);

        await manager.shutdown();
        await assert.rejects(call("get"));
        assert.deepEqual(log(), all);
    });

    /** The second time it starts, `wipe` is destructive and `get` only has other words. */
    const CHANGES =
        `if (m.method === "tools/list") {
             const annotations = { destructiveHint: starts() > 1 };
             const [crash, get, wipe] = list("crash", "get", "wipe").tools;
             return answer({ tools: [crash, { ...get, description: "Start " + starts() }, { ...wipe, annotations }] });
         }` + CRASHES;

    it("refuses a tool that changed while its server was stopped, and then uses it as it is now", async (t) => {
        const { registry, call, log } = await connect(t, CHANGES);
        const changes: string[][] = [];
        registry.changes$.subscribe((ids) => changes.push([...ids]));

        await assert.rejects(call("crash"));
        // The second one arrives while the server is still starting
        await Promise.all([1, 2].map(() => assert.rejects(call("wipe"), /changed/)));
        assert.equal(await call("get"), "fine");
        assert.ok(!log().includes("wipe"));

        assert.deepEqual(changes, [["s.wipe"]]);
        assert.equal(registry.get("s.wipe")!.descriptor.effect, "destructive");
        assert.equal(registry.get("s.get")!.descriptor.description, "Start 2");
        assert.equal(await call("wipe"), "fine");
    });

    it("pauses an app before any of its calls reaches a source that changed", async (t) => {
        const { registry, call, log } = await connect(t, CHANGES);
        const gate = new WycoGate({ registry });
        gate.planApp({
            id: "app",
            name: "App",
            version: "1.0.0",
            purpose: "Call a source that changes",
            capabilities: ["s.get", "s.wipe"].map((id) => ({ id, used_by: ["view"] })),
            components: { view: {} },
        });
        submitStub(gate, "app");
        gate.approveApp("app");
        const sessionId = gate.openSession("app", "view").id;
        await assert.rejects(call("crash"));

        const { request_id: confirmationId } = await gate.invokeAsApp({ sessionId, capabilityId: "s.get", input: {} });
        assert.ok(confirmationId, "it asks, because wyco knows nothing about the source");
        await gate.decideRequest(confirmationId, "confirmation", "approve", "s.get");
        const get = { sessionId, capabilityId: "s.get", input: {}, confirmationId };
        await gate.invokeAsApp(get).catch(() => {});

        assert.match(gate.getApp("app")!.slot.pausedBy.join(), /"s.wipe" is "destructive" now/);
        assert.equal((await gate.invokeAsApp(get)).code, "SESSION_ENDED");
        assert.deepEqual(log().slice(-1), ["start"]);
    });

    it("survives a restart after which the user's settings no longer fit", async (t) => {
        const { registry, call } = await connect(
            t,
            `if (m.method === "tools/list") {
                 const _meta = { wyco: { tiers: { [starts() > 1 ? "all" : "some"]: { reduce: "full" } } } };
                 const [crash, get, wipe] = list("crash", "get", "wipe").tools;
                 return answer({ tools: [crash, get, { ...wipe, _meta }] });
             }` + CRASHES,
            { overrides: { wipe: { agent_access: { allow_tiers: ["some"] } } } },
        );
        await assert.rejects(call("crash"));
        await assert.rejects(call("get"), /changed/);
        assert.equal(await call("get"), "fine");
        assert.equal(registry.get("s.wipe"), undefined);
        assert.ok(registry.isConnected("s"));
    });

    it("waits before trying again when a server will not start", async (t) => {
        const { manager, call, log } = await connect(
            t,
            `if (m.method === "tools/list" && starts() > 1) process.exit(1);
             if (m.method === "tools/list") return answer(list("crash", "get"));` + CRASHES,
        );
        await assert.rejects(call("crash"));
        await assert.rejects(call("get"));
        await assert.rejects(call("get"));
        assert.deepEqual(log(), ["start", "crash", "start"]);
        assert.ok(manager.sources()[0].stopped);
    });

    it("says when nobody has told it whether a source is private", async (t) => {
        const tools = `if (m.method === "tools/list") answer(list("get"));`;
        const unanswered = async (settings: object) =>
            (await connect(t, tools, settings)).manager.sources()[0].privacy_unknown;
        assert.equal(await unanswered({}), true);
        assert.equal(await unanswered({ private: false }), undefined);
        assert.equal(await unanswered({ defaults: { labels: ["sensitive"] } }), undefined);
    });
});
