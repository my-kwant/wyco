import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { z } from "zod";
import { capability, createServer, zodToJsonSchema } from "../dist/index.js";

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
            capability("shares.list", {
                description: "List shares",
                labels: ["sensitive"],
                input: z.object({}),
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
