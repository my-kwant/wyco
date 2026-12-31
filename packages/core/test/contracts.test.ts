import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    ApprovalRequestSchema,
    CapabilityDescriptorSchema,
    ClientFrameSchema,
    DaemonFrameSchema,
    DecisionRecordSchema,
    UnitManifestSchema,
    UnitPlanSchema,
    capabilityExportName,
    decodeClientFrame,
    encodeFrame,
    lineReader,
    parseMessage,
} from "../dist/index.js";
import { readableName, unitTitle } from "../dist/shell.js";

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

describe("UnitManifestSchema", () => {
    const view = {
        purpose: "Show how full the shares are, and restart services",
        runs: "screen",
        uses: {
            "nas.shares.list": { tier: "metadata_only" },
            "nas.service.restart": { tier: "full", confirm: "per_invocation", max_calls_per_minute: 2 },
            "hot-shares": { tier: "full" },
        },
        input: { type: "object", properties: { limit: { type: "number" } } },
    };
    const program = {
        purpose: "Watch the temperature",
        runs: "background",
        uses: { "nas.metrics.watch": { tier: "full" } },
        output: { shape: "stream", schema: { type: "object", properties: { tempC: { type: "number" } } } },
    };
    const problemsOf = (manifest: object) =>
        UnitManifestSchema.safeParse(manifest).error?.issues.map(({ path }) => path.join(".")) ?? [];

    it("accepts a view and a program, and nothing to use at all", () => {
        assert.deepEqual(UnitManifestSchema.parse(view), view);
        assert.deepEqual(UnitManifestSchema.parse(program), program);
        assert.deepEqual(UnitManifestSchema.parse({ purpose: "A calculator", runs: "screen" }).uses, {});
    });

    it("rejects a use without a tier, instead of taking it to mean everything", () => {
        assert.deepEqual(problemsOf({ ...view, uses: { "nas.shares.list": {} } }), ["uses.nas.shares.list.tier"]);
    });

    it("rejects what it does not know, also in a use", () => {
        assert.throws(() => UnitManifestSchema.parse({ ...view, name: "NAS" }));
        const uses = { "nas.shares.list": { tier: "full", channel: "agent" } };
        assert.throws(() => UnitManifestSchema.parse({ ...view, uses }));
    });

    it("rejects an input or output that nothing could give or receive", () => {
        assert.deepEqual(problemsOf({ ...program, input: view.input }), []);
        assert.deepEqual(problemsOf({ ...program, input: view.input, output: undefined }), ["output"]);
        assert.deepEqual(problemsOf({ ...view, output: program.output }), ["output"]);
    });

    it("takes several units by ID, and no ID that could be a capability", () => {
        assert.ok(UnitPlanSchema.safeParse({ units: { "nas-panel": view, hotShares: program } }).success);
        for (const id of ["nas.shares", "1st", "", "a b", "x".repeat(65)]) {
            assert.ok(!UnitPlanSchema.safeParse({ units: { [id]: view } }).success, id);
        }
    });

    it("makes a title from the ID", () => {
        assert.equal(unitTitle("hot-shares"), "Hot shares");
        assert.equal(unitTitle("nas_control_panel"), "NAS control panel");
        assert.equal(unitTitle("home-nas"), "Home NAS");
        assert.equal(unitTitle("hotShares2"), "Hot shares2");
        assert.equal(unitTitle("tvRemote"), "TV remote");
    });

    it("spells the words of a name as people do", () => {
        const names = {
            usedGiB: "used GiB",
            total_gib: "total GiB",
            clockGHz: "clock GHz",
            usedKWh: "used kWh",
            energy_kWh: "energy kWh",
            cpuTemp: "CPU temp",
            externalIP: "external IP",
            // Neither of these is about a TV or an ID
            tvoc: "tvoc",
            idle: "idle",
            // Nothing gets lost, because this also names what a unit gets to see
            größe: "größe",
            "a$b c": "a$b c",
        };
        for (const [name, readable] of Object.entries(names)) {
            assert.equal(readableName(name), readable);
        }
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
            actor: "unit",
            actor_id: "nas-control",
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
            action: "activate_revision:panel",
            outcome: "granted",
        };
        for (const actor of ["agent", "unit", "user"]) {
            const requested_by = { actor, actor_id: "someone" };
            assert.deepEqual(DecisionRecordSchema.parse({ ...record, requested_by }).requested_by, requested_by);
        }

        const byPolicy = { ...record, requested_by: { actor: "policy", actor_id: "policy" } };
        assert.throws(() => DecisionRecordSchema.parse(byPolicy));
    });

    it("round-trips ClientFrame and DaemonFrame NDJSON lines", () => {
        const clientFrames = [
            { type: "invoke", req_id: "r1", capability_id: "nas.shares.list", input: {} },
            { type: "cancel", req_id: "r1" },
            { type: "emit", value: { kind: "temp", message: "78C" } },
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
