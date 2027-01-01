import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { serve } from "@hono/node-server";
import { filter } from "rxjs";
import { DiskUnitStore } from "./units/storage.js";
import { WorkerSupervisor } from "./units/supervisor.js";
import { AuditLog } from "./gate/audit.js";
import { WycoGate } from "./gate/gate.js";
import { DeviceChoices } from "./gate/device-choices.js";
import { createDaemonApp } from "./http/app.js";
import { DaemonAuth } from "./http/auth.js";
import { resolveWebUiDistDir } from "./http/shell-page.js";
import { RenderChecker } from "./preview/render-check.js";
import { McpServerManager } from "./sources/mcp-client.js";
import { parseWycoYaml } from "./sources/registry.js";
import { SecretStore } from "./sources/secrets.js";

// Starts the daemon. What tests and other packages use is in exports.ts.

function resolveConfigPath(rawPath: string): string | null {
    if (path.isAbsolute(rawPath)) {
        return fs.existsSync(rawPath) ? rawPath : null;
    }
    const candidates = [path.resolve(process.cwd(), rawPath)];
    if (process.env.INIT_CWD) {
        candidates.push(path.resolve(process.env.INIT_CWD, rawPath));
    }
    for (const candidate of candidates) {
        if (fs.existsSync(candidate)) {
            return candidate;
        }
    }
    return null;
}

const port = Number(process.env.WYCO_PORT ?? 3000);
const stateDir = process.env.WYCO_STATE_DIR ?? path.join(os.homedir(), ".wyco");
const store = new DiskUnitStore(stateDir);
const audit = new AuditLog(path.join(stateDir, "audit.jsonl"));
const deviceChoices = new DeviceChoices(path.join(stateDir, "devices.json"));
const gate = new WycoGate({ store, audit, deviceChoices, agentChoicesFile: path.join(stateDir, "agents.json") });
const supervisor = new WorkerSupervisor(gate);
const mcpManager = new McpServerManager(deviceChoices);
const secrets = new SecretStore(stateDir);
const renderChecker = new RenderChecker();

const rawConfigPath =
    process.env.WYCO_CONFIG ??
    (fs.existsSync(path.join(stateDir, "wyco.yaml"))
        ? path.join(stateDir, "wyco.yaml")
        : undefined);

if (rawConfigPath) {
    const resolved = resolveConfigPath(rawConfigPath);
    if (!resolved) {
        console.error(
            `wyco daemon error: WYCO_CONFIG="${rawConfigPath}" not found (cwd=${process.cwd()}, INIT_CWD=${process.env.INIT_CWD ?? "unset"})`,
        );
        process.exit(1);
    }
    const yamlText = fs.readFileSync(resolved, "utf8");
    gate.registry.loadConfig(parseWycoYaml(yamlText));
    const discovered = await mcpManager.connectAll(
        gate.registry,
        path.dirname(resolved),
        // A key set for this launch wins over the saved one
        (name) => process.env[name] || secrets.get(name),
    );
    console.log(`wyco daemon loaded ${discovered.length} capability(ies) from ${resolved}`);
}

const restored = gate.hydrateFromStore();
if (restored.length > 0) {
    console.log(`wyco daemon restored ${restored.length} unit(s) from ${stateDir}`);
}

gate.slots$.subscribe(({ unitId, pausedBy$ }) => {
    pausedBy$.pipe(filter((changes) => changes.length > 0)).subscribe((changes) => {
        console.log(`wyco daemon paused "${unitId}": ${changes.join("; ")}`);
    });
});

const auth = new DaemonAuth({ stateDir });
const devOrigins = process.env.WYCO_DEV_ORIGIN ? [process.env.WYCO_DEV_ORIGIN] : [];
const app = createDaemonApp(gate, supervisor, {
    auth,
    devOrigins,
    sources: () => mcpManager.sources(),
    renderChecker,
});
const hasUi = resolveWebUiDistDir() !== null;
const server = serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, (info) => {
    console.log(`wyco daemon listening on http://127.0.0.1:${info.port}`);
    if (hasUi) {
        console.log(
            `Open the Trusted Shell (link works once, for 5 minutes):\nhttp://127.0.0.1:${info.port}/#pair=${auth.createPairCode()}`,
        );
    }
});

const shutdown = async () => {
    // First, or open views would take the end of the sources for the end of their streams
    server.close();
    if ("closeAllConnections" in server) {
        server.closeAllConnections();
    }

    await supervisor.shutdown();
    await renderChecker.close();
    await mcpManager.shutdown();
    process.exit(0);
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
