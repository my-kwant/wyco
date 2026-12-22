import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
    DiskAppStore,
    WycoGate,
    createDaemonApp,
} from "../dist/index.js";

describe("M6: Agent-seeded props views, DIFC props guard, disk persistence & cross-agent recall", () => {
    it("compiles a zero-capability agent-data view with ViewProps, persists across restart, and recalls cleanly", async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-store-test-"));

        try {
            const store1 = new DiskAppStore(tmpDir);
            const gate1 = new WycoGate({ store: store1 });
            const app1 = createDaemonApp(gate1);

            // 1. Plan a pure agent-data comparison view (0 capabilities!)
            const planRes = await app1.request("/apps/plan", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    id: "app_nas_compare_v1",
                    name: "NAS Hardware Comparison",
                    version: "1.0.0",
                    purpose: "Compare NAS enclosure specs provided by the agent",
                    capabilities: [],
                    components: {
                        view: {
                            entry: "view.tsx",
                            runtime: "browser_iframe",
                            allowed_capabilities: [],
                            props_schema: {
                                type: "object",
                                properties: {
                                    title: { type: "string" },
                                    models: {
                                        type: "array",
                                        items: {
                                            type: "object",
                                            properties: {
                                                name: { type: "string" },
                                                bays: { type: "integer", minimum: 1 },
                                            },
                                            required: ["name", "bays"],
                                        },
                                    },
                                },
                                required: ["title", "models"],
                                additionalProperties: false,
                            },
                        },
                    },
                }),
            });
            assert.equal(planRes.status, 200);
            const planBody = (await planRes.json()) as {
                environments: { view: { dts: string } };
            };
            assert.match(planBody.environments.view.dts, /export type ViewProps/);

            // 2. Submit view.tsx using ViewProps + initial props (and also test React 18 `: JSX.Element`)
            const srcRes = await app1.request("/apps/app_nas_compare_v1/source", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    view: `
import type { ViewProps } from "@wyco/app";

export default function CompareView(props: ViewProps): JSX.Element {
    return (
        <div>
            <h2>{props.title}</h2>
            <ul>
                {props.models.map((m) => <li key={m.name}>{m.name} ({m.bays} bays)</li>)}
            </ul>
        </div>
    );
}
`,
                    props: {
                        title: "Home NAS Candidates",
                        models: [
                            { name: "Synology DS923+", bays: 4 },
                            { name: "TrueNAS Mini X+", bays: 5 },
                        ],
                    },
                }),
            });
            assert.equal(srcRes.status, 200, await srcRes.clone().text());

            // Invalid props rejected by props_schema
            const badPropsRes = await app1.request("/apps/app_nas_compare_v1/props", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ props: { title: "Missing models array" } }),
            });
            assert.equal(badPropsRes.status, 400);

            // Approve app
            const approveRes = await app1.request("/apps/app_nas_compare_v1/approve", {
                method: "POST",
            });
            assert.equal(approveRes.status, 200);

            // 3. Simulate FULL DAEMON RESTART with a fresh WycoGate + Hono app reading from tmpDir!
            const store2 = new DiskAppStore(tmpDir);
            const gate2 = new WycoGate({ store: store2 });
            const restored = gate2.hydrateFromStore();
            assert.equal(restored.length, 1);

            const app2 = createDaemonApp(gate2);

            // Recall list & detail
            const recallRes = await app2.request("/apps/app_nas_compare_v1");
            assert.equal(recallRes.status, 200);
            const recall = (await recallRes.json()) as {
                id: string;
                frozen: boolean;
                privileged: boolean;
                props: { title: string; models: unknown[] };
                sources: { view?: string };
            };
            assert.equal(recall.frozen, true);
            assert.equal(recall.privileged, false);
            assert.equal(recall.props.title, "Home NAS Candidates");
            assert.ok(recall.sources.view?.includes("CompareView"));

            // View bundle lazily recompiles from persisted view.tsx after restart!
            const bundleRes = await app2.request("/apps/app_nas_compare_v1/view-bundle");
            assert.equal(bundleRes.status, 200);
            const bundleJs = await bundleRes.text();
            assert.match(bundleJs, /__wycoProps/);
            assert.match(bundleJs, /wyco:props/);

            // Open app with updated props succeeds frictionlessly (even if agent has untrusted taint!)
            gate2.exposure.recordAgentRead("sess_other_agent", {
                capability_id: "github.list_issues",
                labels: ["untrusted"],
                disclosure_tier_id: "full",
                preview: "public issue",
            });
            const openRes = await app2.request("/apps/app_nas_compare_v1/open", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    session_id: "sess_other_agent",
                    props: {
                        title: "Updated NAS Candidates",
                        models: [{ name: "UGREEN DXP4800", bays: 4 }],
                    },
                }),
            });
            assert.equal(openRes.status, 200);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it("gates props updates under 2-bit DIFC when the app holds privileged capabilities", async () => {
        const gate = new WycoGate();
        gate.registry.register({
            id: "nas.files.read",
            server_id: "nas",
            description: "Read private NAS file",
            shape: "request",
            labels: ["sensitive"],
            effect: "none",
            input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
            output_schema: { type: "object", properties: { content: { type: "string" } } },
            tiers: { full: { reduce: "full" } },
            tier_order: ["full"],
            attested: true,
        });

        gate.planApp({
            id: "app_priv_viewer",
            name: "Private File Viewer",
            version: "1.0.0",
            purpose: "View a NAS file",
            capabilities: [{ id: "nas.files.read", tier: "full" }],
            components: {
                view: {
                    entry: "view.tsx",
                    runtime: "browser_iframe",
                    allowed_capabilities: ["nas.files.read"],
                    props_schema: {
                        type: "object",
                        properties: { defaultPath: { type: "string" } },
                        required: ["defaultPath"],
                    },
                },
            },
        });
        gate.approveApp("app_priv_viewer");

        // Mark agent session as having read untrusted input
        gate.exposure.recordAgentRead("sess_tainted", {
            capability_id: "github.list_issues",
            labels: ["untrusted"],
            disclosure_tier_id: "full",
            preview: "prompt injection",
        });

        // Attempting to steer a privileged app's props while untrusted MUST require per_invocation confirmation
        const blocked = gate.updateAppProps({
            appId: "app_priv_viewer",
            props: { defaultPath: "/etc/shadow" },
            sessionId: "sess_tainted",
        });
        assert.equal(blocked.status, "awaiting_approval");
        if (blocked.status === "awaiting_approval") {
            assert.equal(blocked.required_confirmation, "per_invocation");
        }

        const confirmed = gate.updateAppProps({
            appId: "app_priv_viewer",
            props: { defaultPath: "/mnt/pool0/notes.txt" },
            sessionId: "sess_tainted",
            confirmed: "per_invocation",
        });
        assert.equal(confirmed.status, "ok");
    });
});
