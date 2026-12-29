import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    ApplicationManifestSchema,
    ApprovalRequestSchema,
    CapabilityDescriptorSchema,
    ClientFrameSchema,
    DaemonFrameSchema,
    DecisionRecordSchema,
    capabilityExportName,
    decodeClientFrame,
    encodeFrame,
    grantsOf,
    lineReader,
    parseMessage,
} from "../dist/index.js";

describe("CapabilityDescriptorSchema & capabilityExportName", () => {
    it("accepts a valid NAS shares.list capability with ordered tiers", () => {
        const parsed = CapabilityDescriptorSchema.parse({
            id: "nas.shares.list",
            server_id: "nas",
            description: "List NAS shares and capacity",
            shape: "request",
            labels: ["sensitive"],
            effect: "none",
            input_schema: { type: "object", properties: {} },
            output_schema: { type: "array", items: { type: "object" } },
            tiers: {
                count: { reduce: "count" },
                metadata_only: { fields: ["name", "usedPct"] },
                full: { reduce: "full" },
            },
            tier_order: ["count", "metadata_only", "full"],
            attested: true,
        });

        assert.equal(parsed.id, "nas.shares.list");
        assert.deepEqual(parsed.tier_order, ["count", "metadata_only", "full"]);
    });

    it("rejects tier_order mismatch with tiers keys", () => {
        assert.throws(() =>
            CapabilityDescriptorSchema.parse({
                id: "nas.shares.list",
                server_id: "nas",
                description: "List NAS shares",
                shape: "request",
                input_schema: {},
                output_schema: {},
                tiers: {
                    metadata_only: { fields: ["name"] },
                    full: { reduce: "full" },
                },
                tier_order: ["full"],
            }),
        );
    });

    it("derives deterministic camelCase export names without collisions", () => {
        assert.equal(capabilityExportName("nas.shares.list", "nas"), "sharesList");
        assert.equal(capabilityExportName("nas.files.read", "nas"), "filesRead");
        assert.equal(capabilityExportName("nas.files.write", "nas"), "filesWrite");
        assert.equal(capabilityExportName("nas.metrics.watch", "nas"), "metricsWatch");
        assert.equal(capabilityExportName("github.list_issues", "github"), "listIssues");
        assert.equal(capabilityExportName("shares"), "shares");
    });
});

describe("ApplicationManifestSchema (wyco.json)", () => {
    const nasDemoManifest = {
        id: "app_nas_control_v1",
        name: "Home NAS Dashboard & Disk Watcher",
        version: "1.0.0",
        purpose: "Monitor share capacity, browse local files, and restart NAS services",
        capabilities: [
            { id: "nas.shares.list", tier: "metadata_only", used_by: ["view", "watcher"] },
            { id: "nas.metrics.watch", tier: "full", used_by: ["view", "watcher"] },
            { id: "nas.files.read", tier: "full", used_by: ["view"] },
            {
                id: "nas.service.restart",
                tier: "full",
                used_by: ["view"],
                confirm: "per_invocation",
                max_calls_per_minute: 2,
            },
        ],
        components: {
            view: { allowed_streams: ["watcher"] },
            watcher: {
                output_schema: {
                    type: "object",
                    properties: {
                        kind: { type: "string", enum: ["temp", "capacity"] },
                        message: { type: "string" },
                    },
                    required: ["kind", "message"],
                    additionalProperties: false,
                },
            },
        },
    };

    it("validates the canonical NAS Demo wyco.json", () => {
        const parsed = ApplicationManifestSchema.parse(nasDemoManifest);
        assert.equal(parsed.id, "app_nas_control_v1");
        assert.equal(parsed.components.watcher?.runtime, "deno_worker");
        assert.equal(parsed.components.view?.runtime, "browser_iframe");
    });

    it("fills in what the name of a component already says", () => {
        const { view, watcher } = nasDemoManifest.components;
        assert.deepEqual(
            ApplicationManifestSchema.parse({
                ...nasDemoManifest,
                components: {
                    view: { ...view, entry: "view.tsx", runtime: "browser_iframe" },
                    watcher: { ...watcher, entry: "watcher.ts", runtime: "deno_worker" },
                },
            }),
            ApplicationManifestSchema.parse(nasDemoManifest),
        );
    });

    it("rejects a capability that no component uses, or one the app doesn't have", () => {
        const usedBy = (names: string[], components: object = nasDemoManifest.components) => () =>
            ApplicationManifestSchema.parse({
                ...nasDemoManifest,
                capabilities: [{ id: "nas.shares.list", tier: "full", used_by: names }],
                components,
            });
        assert.throws(usedBy([]), /leave out a capability that nothing uses/);
        assert.throws(usedBy(["sidebar"]), /used_by/);
        assert.throws(usedBy(["watcher"], { view: {} }), /the app has no .*watcher/);
    });

    it("lists the capabilities of one component, and reads used_by as a set", () => {
        const parsed = ApplicationManifestSchema.parse({
            ...nasDemoManifest,
            capabilities: [
                { id: "a", tier: "full", used_by: ["watcher", "view", "watcher"] },
                { id: "b", tier: "full", used_by: ["view"] },
            ],
        });
        assert.deepEqual(parsed.capabilities[0].used_by, ["view", "watcher"]);
        assert.deepEqual(grantsOf(parsed, "view").map(({ id }) => id), ["a", "b"]);
        assert.deepEqual(grantsOf(parsed, "watcher").map(({ id }) => id), ["a"]);
    });

    it("rejects a capability without a tier, instead of taking it to mean everything", () => {
        const { success, error } = ApplicationManifestSchema.safeParse({
            ...nasDemoManifest,
            capabilities: [{ id: "nas.shares.list", used_by: ["view"] }],
        });
        assert.equal(success, false);
        assert.deepEqual(error?.issues.map(({ path }) => path), [["capabilities", 0, "tier"]]);
    });

    it("rejects view referencing watcher stream when watcher component is missing", () => {
        const broken = {
            ...nasDemoManifest,
            components: {
                view: nasDemoManifest.components.view,
            },
        };
        assert.throws(() => ApplicationManifestSchema.parse(broken), /no watcher component/);
    });

    it("rejects view referencing unknown stream names (e.g. alerts instead of watcher)", () => {
        const broken = structuredClone(nasDemoManifest);
        broken.components.view.allowed_streams = ["alerts"];
        assert.throws(() => ApplicationManifestSchema.parse(broken), /unknown stream/);
    });

    it("accepts optional input_constraints narrowing on capability grants", () => {
        const narrowed = structuredClone(nasDemoManifest);
        (narrowed.capabilities[3] as Record<string, unknown>).input_constraints = {
            type: "object",
            properties: {
                name: { type: "string", enum: ["smb", "plex"] },
            },
        };
        const parsed = ApplicationManifestSchema.parse(narrowed);
        assert.deepEqual(parsed.capabilities[3].input_constraints, {
            type: "object",
            properties: {
                name: { type: "string", enum: ["smb", "plex"] },
            },
        });
    });

    it("rejects unknown fields on capability grants (such as legacy channel)", () => {
        const legacy = structuredClone(nasDemoManifest);
        (legacy.capabilities[0] as Record<string, unknown>).channel = "agent";
        assert.throws(() => ApplicationManifestSchema.parse(legacy));
    });
});

describe("ApprovalRequest, DecisionRecord, and Wire Frames", () => {
    it("validates ApprovalRequest and DecisionRecord", () => {
        const request = ApprovalRequestSchema.parse({
            id: "req_1",
            kind: "agent_call",
            status: "awaiting_release",
            required: "none",
            target: "nas.shares.list",
            disclosure_tier_id: "metadata_only",
            channel: "agent",
            labels: ["sensitive"],
            actor_id: "agent",
            purpose: "check capacity",
            input: {},
            payload: [{ name: "media" }],
            created_at: 1,
            expires_at: 2,
        });
        assert.equal(request.status, "awaiting_release");

        const record = DecisionRecordSchema.parse({
            id: "dec_1",
            at: 1734819000000,
            actor: "app",
            actor_id: "app_nas_control_v1",
            purpose: "Monitor share capacity",
            action: "approve_manifest",
            outcome: "granted",
        });
        assert.equal(record.outcome, "granted");
    });

    it("records who decided and who asked, but never that wyco's own rules asked", () => {
        const record = {
            id: "dec_1",
            at: 1,
            actor: "policy",
            actor_id: "policy",
            purpose: "",
            action: "activate_revision:app",
            outcome: "granted",
        };
        for (const actor of ["agent", "app", "user"]) {
            const requested_by = { actor, actor_id: "someone" };
            assert.deepEqual(DecisionRecordSchema.parse({ ...record, requested_by }).requested_by, requested_by);
        }

        const byPolicy = { ...record, requested_by: { actor: "policy", actor_id: "policy" } };
        assert.throws(() => DecisionRecordSchema.parse(byPolicy));
    });

    it("round-trips ClientFrame and DaemonFrame NDJSON lines", () => {
        const clientFrames = [
            { type: "invoke", req_id: "r1", capability_id: "nas.shares.list", input: {} },
            { type: "subscribe_stream", req_id: "r2", stream_id: "watcher" },
            { type: "cancel", req_id: "r1" },
            { type: "emit", value: { kind: "temp", message: "78C" } },
            { type: "notify", level: "alert", message: "NAS temp critical: 78°C" },
        ] as const;

        for (const frame of clientFrames) {
            const parsed = ClientFrameSchema.parse(frame);
            const decoded = decodeClientFrame(encodeFrame(parsed));
            assert.deepEqual(decoded, parsed);
        }

        const daemonFrames = [
            { type: "status", req_id: "r1", status: "awaiting_approval" },
            {
                type: "data",
                req_id: "r1",
                signal: {
                    value: { tempC: 78 },
                    sources: [
                        {
                            capability_id: "nas.metrics.watch",
                            disclosure_tier_id: "full",
                            labels: ["sensitive"],
                        },
                    ],
                    timestamp: 1734819000000,
                },
            },
            { type: "complete", req_id: "r1" },
            { type: "error", req_id: "r1", code: "RATE_LIMITED", message: "Too many calls" },
        ] as const;

        for (const frame of daemonFrames) {
            const parsed = DaemonFrameSchema.parse(frame);
            assert.deepEqual(JSON.parse(encodeFrame(parsed)), parsed);
        }
    });
});

describe("Messages between programs", () => {
    it("come in lines, also if a text in them has other line breaks", () => {
        const lines: string[] = [];
        const read = lineReader((line) => lines.push(line));
        const sent = '50%\r{"a":"é\u2028\u2029"}\r\n\n{"b":1}\n{"cut';
        // Byte by byte, so that characters are split too
        for (const byte of new TextEncoder().encode(sent)) {
            read(Uint8Array.of(byte));
        }
        read(' off":2}\n');
        assert.deepEqual(lines, ["50%", '{"a":"é\u2028\u2029"}', '{"b":1}', '{"cut off":2}']);
    });

    it("are objects, and nothing else that JSON allows", () => {
        assert.deepEqual(parseMessage('{"id":1}'), { id: 1 });
        for (const line of ["null", "1", '"text"', "[1]", "{"]) {
            assert.equal(parseMessage(line), null, line);
        }
    });
});
