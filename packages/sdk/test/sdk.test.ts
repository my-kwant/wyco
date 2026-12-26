import assert from "node:assert/strict";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { z } from "zod";
import { createServer, fire, request, stream, zodToJsonSchema } from "../dist/index.js";

describe("zodToJsonSchema metadata & constraint preservation", () => {
    it("preserves .describe(), .min(), .max(), .default(), .regex(), and enums", () => {
        const schema = z.object({
            targetTempC: z
                .number()
                .min(30)
                .max(80)
                .default(55)
                .describe("Safe target fan temp"),
            service: z.enum(["smb", "nfs", "plex"]).describe("Service name"),
            path: z
                .string()
                .min(1)
                .regex(/^\/srv\//)
                .describe("Share path"),
        });

        const js = zodToJsonSchema(schema);
        const props = js.properties as Record<string, Record<string, unknown>>;

        assert.equal(props.targetTempC.type, "number");
        assert.equal(props.targetTempC.minimum, 30);
        assert.equal(props.targetTempC.maximum, 80);
        assert.equal(props.targetTempC.default, 55);
        assert.equal(props.targetTempC.description, "Safe target fan temp");

        assert.deepEqual(props.service.enum, ["smb", "nfs", "plex"]);
        assert.equal(props.service.description, "Service name");

        assert.equal(props.path.minLength, 1);
        assert.equal(props.path.pattern, "^\\/srv\\/");
        assert.deepEqual(js.required, ["service", "path"]);
    });
});

describe("WycoServer capability registration & invocation", () => {
    it("builds attested CapabilityDescriptors and normalizes '*' tier to full reducer", async () => {
        const srv = createServer("nas", { description: "Test NAS" });
        srv.register(
            request("shares.list", {
                description: "List shares",
                labels: ["sensitive"],
                output: z.array(z.object({ name: z.string(), usedPct: z.number() })),
                tiers: {
                    count: { reduce: "count" },
                    metadata_only: { fields: ["name", "usedPct"] },
                    full: "*",
                },
                handler: async () => [{ name: "media", usedPct: 45 }],
            }),
        );

        const [desc] = srv.descriptors();
        assert.equal(desc.id, "nas.shares.list");
        assert.equal(desc.attested, true);
        assert.deepEqual(desc.tiers.full, { reduce: "full" });
        assert.deepEqual(desc.tier_order, ["count", "metadata_only", "full"]);

        const out = await srv.invoke("shares.list", {});
        assert.deepEqual(out, [{ name: "media", usedPct: 45 }]);
    });
});

describe("request, stream and fire", () => {
    const text = { description: "", output: z.string() };
    const action = { description: "", effect: "mutating" } as const;

    it("types each handler by its shape", () => {
        request("ok", { ...text, input: z.object({ n: z.number() }), handler: async (_ctx, { n }) => n.toFixed() });
        stream("ok", { ...text, handler: async function* () { yield "x"; } });
        fire("ok", { ...action, input: z.object({ s: z.string() }), handler: (_ctx, { s }) => void s.trim() });
        fire("ok", { ...action, handler: async () => {} });

        // @ts-expect-error a request returns its output
        request("bad", { ...text, handler: async () => {} });
        // @ts-expect-error a request gives one value
        request("bad", { ...text, handler: async function* () { yield "x"; } });
        // @ts-expect-error a stream yields its values
        stream("bad", { ...text, handler: async () => "x" });
        // @ts-expect-error a stream yields what it declares
        stream("bad", { ...text, handler: async function* () { yield 1; } });
        // @ts-expect-error `fire` has no output
        fire("bad", { ...action, output: z.string(), handler: () => {} });
        // @ts-expect-error `fire` says what it does
        fire("bad", { description: "", handler: () => {} });
        // @ts-expect-error not part of its input
        fire("bad", { ...action, input: z.object({ s: z.string() }), handler: (_ctx, { t }) => void t });
    });

    it("waits for an action, and reports its failure", async () => {
        const watered: string[] = [];
        const garden = createServer("garden", { description: "" });
        garden.register(
            fire("water", {
                ...action,
                input: z.object({ plant: z.string() }),
                handler: async (_ctx, { plant }) => {
                    await new Promise((resolve) => setImmediate(resolve));
                    if (plant === "cactus") {
                        throw new Error("Too wet");
                    }
                    watered.push(plant);
                },
            }),
        );

        assert.equal(garden.descriptors()[0].output_schema.type, "null");
        assert.equal(await garden.invoke("water", { plant: "fern" }), null);
        assert.deepEqual(watered, ["fern"]);
        await assert.rejects(garden.invoke("water", { plant: "cactus" }), /Too wet/);
        await assert.rejects(garden.invoke("water", {}), /plant/);
    });

    it("tells a request's handler when the call is cancelled", { timeout: 5_000 }, async () => {
        const server = createServer("s", { description: "" });
        const started = new PassThrough();
        const stopped = new PassThrough();
        server.register(
            request("slow", {
                ...text,
                handler: async ({ signal }) => {
                    started.write("x");
                    await once(signal, "abort");
                    stopped.write("x");
                    return "late";
                },
            }),
        );

        const input = new PassThrough();
        const serving = server.serve({ input, output: new PassThrough() });
        const send = (message: object) => input.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
        send({ id: 7, method: "tools/call", params: { name: "slow" } });
        await once(started, "data");
        send({ method: "notifications/cancelled", params: { requestId: 7 } });
        await once(stopped, "data");

        input.end();
        await serving;
    });
});
