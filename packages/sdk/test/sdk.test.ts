import assert from "node:assert/strict";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { z } from "zod";
import { action, control, createServer, request, stream, zodToJsonSchema } from "../dist/index.js";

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

        const js = zodToJsonSchema(schema, "input");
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

describe("request, stream and action", () => {
    const text = { description: "", output: z.string() };

    it("types each handler by its shape", () => {
        request("ok", { ...text, input: z.object({ n: z.number() }), handler: async (_ctx, { n }) => n.toFixed() });
        stream("ok", { ...text, handler: async function* () { yield "x"; } });
        action("ok", { description: "", input: z.object({ s: z.string() }), handler: (_ctx, { s }) => void s.trim() });
        action("ok", { description: "", asksWhen: "never", handler: async () => {} });
        action("ok", { ...text, handler: async () => "x" });

        // @ts-expect-error a request returns its output
        request("bad", { ...text, handler: async () => {} });
        // @ts-expect-error a request gives one value
        request("bad", { ...text, handler: async function* () { yield "x"; } });
        // @ts-expect-error a stream yields its values
        stream("bad", { ...text, handler: async () => "x" });
        // @ts-expect-error a stream yields what it declares
        stream("bad", { ...text, handler: async function* () { yield 1; } });
        // @ts-expect-error an action with an output returns it
        action("bad", { ...text, handler: () => {} });
        // @ts-expect-error only an action asks by itself
        request("bad", { ...text, asksWhen: "always", handler: async () => "x" });
        // @ts-expect-error not part of its input
        action("bad", { description: "", input: z.object({ s: z.string() }), handler: (_ctx, { t }) => void t });
    });

    it("waits for an action, and reports its failure", async () => {
        const watered: string[] = [];
        const garden = createServer("garden", { description: "" });
        garden.register(
            action("water", {
                description: "",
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

    it("goes on after a line that is no message", async () => {
        const server = createServer("notes", { description: "Notes" });
        const [input, answers] = [new PassThrough(), new PassThrough()];
        const got: any[] = [];
        answers.on("data", (line) => got.push(JSON.parse(String(line))));
        const serving = server.serve({ input, output: answers });
        input.end(`null\n${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
        await serving;
        await new Promise(setImmediate);

        const [first, second] = got;
        assert.equal(first.error.code, -32700);
        assert.deepEqual(second, { jsonrpc: "2.0", id: 1, result: { tools: [] } });
    });

    it("does not say what an output is that its schema makes something else of", () => {
        const server = createServer("notes", { description: "Notes" });
        const size = z.string().transform((text) => text.length);
        const shape = z.object({ size, name: z.string().refine((name) => name !== "") });
        server.register(request("find", { description: "", input: shape, output: shape, handler: async () => ({ size: 1, name: "a" }) }));

        const [{ input_schema: input, output_schema: output }] = server.descriptors();
        assert.deepEqual(input.properties, { size: { type: "string" }, name: { type: "string" } });
        assert.deepEqual(output.properties, { size: {}, name: { type: "string" } });
    });

    it("says where null is allowed", () => {
        const server = createServer("fan", { description: "Fan" });
        const mode = z.enum(["on", "off"]).nullable();
        server.register(request("mode", { description: "", output: mode, handler: async () => null }));
        server.register(request("rows", { description: "", output: z.array(z.string()).optional(), handler: async () => undefined }));

        const [ofMode, ofRows] = server.descriptors().map(({ output_schema }) => output_schema);
        assert.deepEqual(ofMode, { anyOf: [{ type: "string", enum: ["on", "off"] }, { type: "null" }] });
        assert.deepEqual(ofRows, { type: ["array", "null"], items: { type: "string" } });
    });

    it("answers null if an optional output is not there", async () => {
        const server = createServer("notes", { description: "Notes" });
        const output = z.array(z.string()).optional();
        server.register(request("find", { description: "Find", output, handler: async () => undefined }));

        const [input, answers] = [new PassThrough(), new PassThrough()];
        const serving = server.serve({ input, output: answers });
        input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "find" } })}\n`);
        const [line] = await once(answers, "data");
        assert.deepEqual(JSON.parse(String(line)).result, {
            content: [{ type: "text", text: "null" }],
            structuredContent: null,
        });

        input.end();
        await serving;
    });

    it("says that one app at a time controls something, and how to save and restore it", async () => {
        let color = "white";
        const server = createServer("lamp", { description: "Lamp" });
        server.register(
            control({
                device: "the lamp",
                state: z.object({ color: z.string() }),
                save: async () => ({ color }),
                restore: async (_, saved) => {
                    color = saved.color;
                },
            }),
        );
        const [input, answers] = [new PassThrough(), new PassThrough()];
        const serving = server.serve({ input, output: answers });
        const send = async (method: string, params: object = {}) => {
            input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })}\n`);
            const [line] = await once(answers, "data");
            return JSON.parse(String(line)).result;
        };
        const call = async (args: object) =>
            (await send("tools/call", { name: "control", arguments: args })).structuredContent;

        const [tool] = (await send("tools/list")).tools;
        assert.deepEqual([tool.name, tool._meta.wyco.device], ["control", "the lamp"]);
        const saved = await call({});
        assert.deepEqual(saved, { color: "white" });
        color = "red";
        assert.equal(await call({ restore: saved }), null);
        assert.equal(color, "white");
        input.end();
        await serving;
    });
});
