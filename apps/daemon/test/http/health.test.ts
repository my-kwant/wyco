import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createDaemonApp } from "../../dist/exports.js";

describe("wyco daemon HTTP scaffold", () => {
    it("responds to GET /health", async () => {
        const app = createDaemonApp();
        const res = await app.request("/health");
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.deepEqual(body, { ok: true, service: "wyco-daemon" });
    });
});
