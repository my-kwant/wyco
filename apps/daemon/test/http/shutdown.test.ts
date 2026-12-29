import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const DAEMON = fileURLToPath(new URL("../../dist/index.js", import.meta.url));

/** A source without tools that takes a second to stop, so wyco has to wait for it. */
const SLOW_SOURCE = `
process.on("SIGTERM", () => {});
process.stdin.on("end", () => setTimeout(process.exit, 1000));
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    const { id } = JSON.parse(line);
    if (id) console.log(JSON.stringify({ jsonrpc: "2.0", id, result: { tools: [] } }));
});`;

describe("Stopping the daemon", () => {
    it("lets go of open views before it stops the sources they show", { timeout: 20_000 }, async (t) => {
        const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-shutdown-"));
        fs.writeFileSync(path.join(stateDir, "slow.cjs"), SLOW_SOURCE);
        const config = path.join(stateDir, "wyco.yaml");
        fs.writeFileSync(config, `servers: { slow: { command: [node, slow.cjs] } }`);
        const daemon = spawn(process.execPath, [DAEMON], {
            env: { ...process.env, WYCO_PORT: "0", WYCO_STATE_DIR: stateDir, WYCO_CONFIG: config },
            stdio: ["ignore", "pipe", "ignore"],
        });
        t.after(() => {
            daemon.kill("SIGKILL");
            fs.rmSync(stateDir, { recursive: true, force: true });
        });

        const url = await new Promise<string>((resolve) => {
            let output = "";
            daemon.stdout.on("data", (chunk) => {
                output += chunk;
                const [, address] = /listening on (\S+)\n/.exec(output) ?? [];
                if (address) {
                    resolve(address);
                }
            });
        });
        const token = fs.readFileSync(path.join(stateDir, "shell-token"), "utf8").trim();
        const events = await fetch(`${url}/events/sse`, { headers: { Authorization: `Bearer ${token}` } });
        assert.equal(events.status, 200);
        const exit = once(daemon, "exit");
        daemon.kill("SIGTERM");
        await assert.rejects(events.text());

        // Now it waits for the source, and a view can no longer mistake the end of one for its own
        await sleep(300);
        assert.equal(daemon.exitCode, null);
        await exit;
    });
});
