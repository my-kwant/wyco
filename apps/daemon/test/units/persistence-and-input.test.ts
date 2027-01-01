import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { CapabilityDescriptor, UnitManifest } from "@wyco/core";
import { DaemonAuth, DiskUnitStore, WycoGate, createDaemonApp } from "../../dist/exports.js";
import { install, postCode, view } from "../helpers.ts";

const COMPARE: UnitManifest = view(
    {},
    {
        purpose: "Compare NAS enclosures",
        input: {
            type: "object",
            properties: {
                title: { type: "string" },
                models: {
                    type: "array",
                    items: {
                        type: "object",
                        properties: { name: { type: "string" }, bays: { type: "integer", minimum: 1 } },
                        required: ["name", "bays"],
                    },
                },
            },
            required: ["title", "models"],
            additionalProperties: false,
        },
    },
);

const SOURCE = `
export default function CompareView(props: Input): JSX.Element {
    return (
        <div>
            <h2>{props.title}</h2>
            <ul>
                {props.models.map((m) => <li key={m.name}>{m.name} ({m.bays} bays)</li>)}
            </ul>
        </div>
    );
}
`;

const inputOf = (title: string) => ({ title, models: [{ name: "DS923+", bays: 4 }] });

describe("Views that only show what an agent gives them (M6)", () => {
    it("are built against their input, and are still there after a restart, for any agent", async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-store-test-"));
        try {
            const auth = new DaemonAuth();
            const start = () => {
                const gate = new WycoGate({ store: new DiskUnitStore(tmpDir) });
                assert.equal(gate.hydrateFromStore().length, gate.listUnits().length);
                const app = createDaemonApp(gate, undefined, { auth });
                const as = (token: string) => (method: string, route: string, body?: object) =>
                    app.request(route, {
                        method,
                        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
                        body: body && JSON.stringify(body),
                    });
                return { gate, agent: as(auth.agentToken), shell: as(auth.shellToken) };
            };

            const { gate, agent, shell } = start();
            const planned = await agent("POST", "/units/plan", { units: { compare: COMPARE } });
            assert.equal(planned.status, 200);
            const { units } = (await planned.json()) as { units: Record<string, { declarations: string }> };
            assert.match(units.compare!.declarations, /type Input = /);

            const sent = await postCode((route, body) => agent("POST", route, body), {
                compare: { source: SOURCE, input: inputOf("First") },
            });
            assert.equal(sent.status, 200, await sent.clone().text());
            const digest = gate.approvalDigest(gate.getUnit("compare")!);
            assert.equal((await shell("POST", "/units/compare/approve", { digest })).status, 200);
            const incomplete = { input: { title: "Without models" } };
            assert.equal((await agent("POST", "/units/compare/open", incomplete)).status, 400);

            const later = start();
            const recalled = (await (await later.agent("GET", "/units/compare")).json()) as Record<string, unknown>;
            assert.deepEqual(
                [recalled.approved, recalled.input_asks, recalled.input, recalled.source],
                [true, false, inputOf("First"), SOURCE],
            );
            assert.match(String(recalled.declarations), /type Input = /);

            const bundle = await later.shell("GET", "/units/compare/view-bundle");
            assert.equal(bundle.status, 200);
            assert.match(await bundle.text(), /wyco:props/);

            // Nothing private is in it, so nobody is asked
            const opened = await later.agent("POST", "/units/compare/open", { input: inputOf("Second") });
            assert.equal(opened.status, 200);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

describe("Input that an agent gives a view", () => {
    it("waits for the user if the view could send it or change something, whatever else is planned", async () => {
        const gate = new WycoGate();
        const offer = (id: string, over: Partial<CapabilityDescriptor>) =>
            gate.registry.register(
                {
                    id,
                    server_id: "nas",
                    description: id,
                    shape: "request",
                    labels: [],
                    input_schema: { type: "object", properties: {} },
                    output_schema: {},
                    tiers: { full: { reduce: "full" } },
                    tier_order: ["full"],
                    attested: true,
                    ...over,
                },
                async () => "",
            );
        offer("nas.read", { labels: ["sensitive", "untrusted"] });
        offer("nas.send", { labels: ["external"] });
        offer("nas.restart", { shape: "action", asks_when: "tainted" });

        const input = { type: "object", properties: { path: { type: "string" } } };
        const give = (unitId: string, path: string) =>
            gate.updateInput({ unitId, input: { path }, by: { actor: "agent", actor_id: "agent" } });
        install(gate, {
            reads: view({ "nas.read": {} }, { input }),
            sends: view({ "nas.send": {} }, { input }),
            changes: view({ "nas.restart": {} }, { input }),
        });

        // It shows the user another file, and the agent sees nothing of it
        assert.equal(give("reads", "/media").status, "ok");
        assert.equal(give("sends", "/media").status, "awaiting_approval");

        const asked = give("changes", "/media");
        assert.ok(asked.status === "awaiting_approval");
        assert.deepEqual(gate.getUnit("changes")!.input, {});
        await gate.decideRequest(asked.request_id, "confirmation", "approve");
        assert.deepEqual(gate.getUnit("changes")!.input, { path: "/media" });
        assert.deepEqual(gate.approvals.collect(asked.request_id), { status: "released", payload: undefined });

        // The one that runs can still change something
        gate.planUnits({ units: { changes: view({}, { input }) } });
        assert.equal(give("changes", "/root").status, "awaiting_approval");
    });
});
