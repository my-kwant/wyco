import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { CapabilityRegistry, DaemonAuth, McpServerManager, SecretStore, createDaemonApp } from "../dist/index.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

describe("capability sources", () => {
    it("keeps working sources when others fail, and reports why", async () => {
        const registry = new CapabilityRegistry();
        registry.loadConfig({
            servers: {
                broken: { command: ["node", "-e", "console.error('Error: no key'); process.exit(1)"] },
                missing: { command: ["wyco-no-such-command"] },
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
        } finally {
            await manager.shutdown();
        }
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
                a: { command, secrets: ["A_KEY"], env: { REGION: "eu" } },
                b: { command, secrets: ["B_KEY"] },
            },
        });
        process.env.WYCO_TEST_UNRELATED = "x";
        const manager = new McpServerManager();
        try {
            const saved = new Map([["A_KEY", "value-of-a"]]);
            await manager.connectAll(registry, undefined, (name) => saved.get(name));
            const envOf = async (id: string) => {
                try {
                    await registry.get(id)?.invoker?.({});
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
