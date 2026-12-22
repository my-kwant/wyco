import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { z } from "zod";
import {
    ApplicationManifestSchema,
    ApprovalRequestSchema,
    CapabilityDescriptorSchema,
    ClientFrameSchema,
    DaemonFrameSchema,
    DecisionRecordSchema,
    capabilityExportName,
    createSignalSchema,
    decodeClientFrame,
    decodeDaemonFrame,
    encodeFrame,
    mergeSignalSources,
    signalHasLabel,
    signalLabels,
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
            { id: "nas.shares.list", tier: "metadata_only" },
            { id: "nas.metrics.watch", tier: "full" },
            { id: "nas.files.read", tier: "full" },
            {
                id: "nas.service.restart",
                tier: "full",
                confirm: "per_invocation",
                max_calls_per_minute: 2,
            },
        ],
        components: {
            view: {
                entry: "view.tsx",
                runtime: "browser_iframe",
                allowed_capabilities: [
                    "nas.shares.list",
                    "nas.metrics.watch",
                    "nas.files.read",
                    "nas.service.restart",
                ],
                allowed_streams: ["watcher"],
            },
            watcher: {
                entry: "watcher.ts",
                runtime: "deno_worker",
                allowed_capabilities: ["nas.shares.list", "nas.metrics.watch"],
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

    it("rejects component referencing an undeclared capability", () => {
        const broken = structuredClone(nasDemoManifest);
        broken.components.watcher.allowed_capabilities.push("nas.service.restart");
        broken.capabilities = broken.capabilities.filter((c) => c.id !== "nas.service.restart");

        assert.throws(() => ApplicationManifestSchema.parse(broken), /undeclared capability/);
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

describe("Signal<T> & provenance helpers", () => {
    it("parses typed Signal<T> and merges sources monotonically", () => {
        const MetricSignalSchema = createSignalSchema(
            z.object({ cpuPct: z.number(), tempC: z.number() }),
        );
        const sig = MetricSignalSchema.parse({
            value: { cpuPct: 42, tempC: 68 },
            sources: [
                {
                    capability_id: "nas.metrics.watch",
                    disclosure_tier_id: "full",
                    labels: ["sensitive"],
                },
            ],
            timestamp: 1734819000000,
            seq: 1,
        });

        assert.equal(signalHasLabel(sig, "sensitive"), true);
        assert.equal(signalHasLabel(sig, "untrusted"), false);

        const merged = mergeSignalSources(sig.sources, [
            {
                capability_id: "nas.metrics.watch",
                disclosure_tier_id: "full",
                labels: ["untrusted"],
            },
            {
                capability_id: "nas.shares.list",
                disclosure_tier_id: "metadata_only",
                labels: ["sensitive"],
            },
        ]);

        assert.equal(merged.length, 2);
        assert.deepEqual(signalLabels({ sources: merged }).sort(), ["sensitive", "untrusted"]);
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
                    seq: 0,
                },
            },
            { type: "complete", req_id: "r1" },
            { type: "error", req_id: "r1", code: "RATE_LIMITED", message: "Too many calls" },
        ] as const;

        for (const frame of daemonFrames) {
            const parsed = DaemonFrameSchema.parse(frame);
            const decoded = decodeDaemonFrame(encodeFrame(parsed));
            assert.deepEqual(decoded, parsed);
        }
    });
});
