import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
    DaemonAuth,
    McpServerManager,
    WorkerSupervisor,
    WycoGate,
    createDaemonApp,
    parseWycoYaml,
} from "../../dist/exports.js";
import { openPage, program, view } from "../helpers.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

const ALERTS = `
import { filter, map, merge, switchMap, tap, throttleTime, timer } from "rxjs";
import { metricsWatch, sharesList } from "@wyco/nas";
import { notify } from "@wyco/core";

const temp$ = metricsWatch({ intervalMs: 25 }).pipe(
    filter((m) => m.tempC > 75),
    throttleTime(60_000),
    map((m) => ({ kind: "temp" as const, message: \`Temp \${m.tempC}C\` })),
);

const cap$ = timer(0, 60_000).pipe(
    switchMap(() => sharesList({})),
    filter((list) => list.some((s) => s.usedPct >= 90)),
    map(() => ({ kind: "capacity" as const, message: "Share >= 90%" })),
);

export default () => merge(temp$, cap$).pipe(tap((a) => notify({ level: "alert", message: a.message })));
`;

const BOARD = `
import { useEffect, useState } from "react";
import { metricsWatch, serviceRestart, sharesList } from "@wyco/nas";
import { nasAlerts } from "@wyco/units";

export default function NasDashboard() {
    const [temp, setTemp] = useState<number>(0);
    const [count, setCount] = useState<number>(0);
    const [alerts, setAlerts] = useState<string[]>([]);

    useEffect(() => {
        const s1 = metricsWatch({ intervalMs: 1000 }).subscribe((m) => setTemp(m.tempC));
        const s2 = sharesList({}).subscribe((l) => setCount(l.length));
        const s3 = nasAlerts().subscribe((a) => setAlerts((all) => [...all, a.message]));
        return () => {
            s1.unsubscribe();
            s2.unsubscribe();
            s3.unsubscribe();
        };
    }, []);

    return (
        <div>
            <span>{temp} / {count} / {alerts.join()}</span>
            <button onClick={() => void serviceRestart({ name: "smb" })}>Restart</button>
        </div>
    );
}
`;

const SHARED = { "nas.shares.list": { tier: "metadata_only" }, "nas.metrics.watch": {} };
const UNITS = {
    "nas-alerts": program({ ...SHARED, "core.notify": {} }, {
        purpose: "Tell the user when the NAS is hot or full",
        output: {
            shape: "stream",
            schema: {
                type: "object",
                properties: { kind: { type: "string", enum: ["temp", "capacity"] }, message: { type: "string" } },
                required: ["kind", "message"],
                additionalProperties: false,
            },
        },
    }),
    "home-nas": view({
        ...SHARED,
        "nas.files.read": {},
        "nas.fan.setTargetTemp": {},
        "nas.service.restart": { confirm: "per_invocation", max_calls_per_minute: 2 },
        "nas-alerts": {},
    }),
};

describe("The NAS demo, from the plan to the stop (M5)", () => {
    it("is planned, built, approved once, opened, followed and stopped over HTTP", async () => {
        const configPath = path.join(REPO_ROOT, "examples/mock-nas/wyco.yaml");
        const gate = new WycoGate();
        gate.registry.loadConfig(parseWycoYaml(fs.readFileSync(configPath, "utf8")));

        const mcp = new McpServerManager();
        const supervisor = new WorkerSupervisor(gate);
        const auth = new DaemonAuth();
        const daemon = createDaemonApp(gate, supervisor, { auth });
        const as = (token: string) => async (method: string, route: string, body?: object) => {
            const res = await daemon.request(route, {
                method,
                headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
                body: body && JSON.stringify(body),
            });
            return res;
        };
        const agent = as(auth.agentToken);
        const shell = as(auth.shellToken);
        const json = async (res: Response) => (await res.json()) as Record<string, any>;

        try {
            await mcp.connectAll(gate.registry, path.dirname(configPath));
            const { attestation } = await json(await agent("GET", "/catalogue"));
            assert.equal(attestation.governed_capabilities, 6);

            // An agent plans both units and sends their code
            const planned = await agent("POST", "/units/plan", { units: UNITS });
            assert.equal(planned.status, 200, await planned.clone().text());
            const sent = await agent("POST", "/units/source", {
                units: { "nas-alerts": { source: ALERTS }, "home-nas": { source: BOARD } },
            });
            assert.equal(sent.status, 200, await sent.clone().text());
            const { units } = await json(sent);
            assert.deepEqual(
                Object.keys(UNITS).map((id) => units[id].update),
                ["awaiting_approval", "awaiting_approval"],
            );
            assert.equal((await shell("GET", "/units/home-nas/view-bundle")).status, 403);

            // One decision by the user covers both
            const listed = (await json(await shell("GET", "/units"))).units as Array<Record<string, any>>;
            for (const { decided_with } of listed) {
                assert.deepEqual([...decided_with].sort(), ["home-nas", "nas-alerts"]);
            }
            const { approval_digest: digest } = listed.find(({ id }) => id === "home-nas")!;
            const approved = await json(await shell("POST", "/units/home-nas/approve", { digest }));
            assert.equal(approved.decisions.length, 2);

            const loaded = await shell("GET", "/units/home-nas/view-bundle");
            assert.equal(loaded.status, 200);
            const bundle = await loaded.text();
            assert.ok(bundle.length > 10_000, "Expected React and RxJS in it");
            assert.match(bundle, /__wycoPort/);

            // The open view follows the program, which runs for that long
            const view_key = loaded.headers.get("X-Wyco-View-Key")!;
            const page = await openPage((route) => shell("GET", route));
            const opening = await shell("POST", "/units/home-nas/sessions", { view_key, page_id: page.id });
            const { session_id } = await json(opening);
            const alerts = { session_id, capability_id: "nas-alerts", stream_id: "alerts" };
            assert.equal((await shell("POST", "/invoke/unit/stream", alerts)).status, 200);
            await page.hears(/"alerts".*"temp"/);
            const received = await page.hears(/"alerts".*"capacity"/);
            assert.match(received, /"nas\.metrics\.watch"/, "says what the value was made from");
            const status = await json(await shell("GET", "/units/nas-alerts/status"));
            assert.equal(status.running, true);
            assert.ok(status.notifications.length >= 2);

            // The user keeps it on, and the view closes
            assert.equal((await shell("POST", "/units/nas-alerts/start")).status, 200);
            await shell("DELETE", `/sessions/${session_id}`);
            assert.equal(supervisor.isRunning("nas-alerts"), true);
            assert.equal((await shell("POST", "/units/nas-alerts/stop")).status, 200);
            await page.close();

            // What is for the user's eyes only stays out of the agent's answer
            const shown = await agent("POST", "/invoke/agent", {
                capability_id: "nas.files.read",
                tier: "full",
                channel: "view_only",
                input: { path: "/mnt/pool0/backups/status.log" },
                purpose: "Show the backup log to the user only",
            });
            assert.equal(shown.status, 200);
            assert.doesNotMatch(await shown.text(), /snapshot_042/);
            const { entries } = await json(await shell("GET", "/view/json"));
            assert.equal(entries.length, 1);
            assert.match(entries[0].signal.value.content, /snapshot_042/);
        } finally {
            await supervisor.shutdown();
            await mcp.shutdown();
        }
    });
});
