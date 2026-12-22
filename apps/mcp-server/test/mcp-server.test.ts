import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { WycoMcpFrontend } from "../dist/index.js";

describe("WycoMcpFrontend stdio MCP contract", () => {
    it("lists wyco tools and enforces zero-byte return on channel=view_only", async () => {
        const calls: Array<{ url: string; body?: unknown }> = [];
        const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = String(input);
            const body = init?.body ? JSON.parse(String(init.body)) : undefined;
            calls.push({ url, body });

            if (url.endsWith("/catalogue")) {
                return new Response(
                    JSON.stringify({
                        capabilities: [{ id: "nas.shares.list", server_id: "nas" }],
                        attestation: { governed_capabilities: 1, ambient_warning: "honest", attested_at: 1 },
                    }),
                    { status: 200, headers: { "Content-Type": "application/json" } },
                );
            }
            if (url.endsWith("/invoke/agent")) {
                return new Response(
                    JSON.stringify({
                        status: "ok",
                        channel: "view_only",
                        signal: {
                            value: [{ name: "secret-share", mountPath: "/mnt/private" }],
                            sources: [{ capability_id: "nas.shares.list", disclosure_tier_id: "full", labels: ["sensitive"] }],
                            timestamp: 1,
                            seq: 0,
                        },
                    }),
                    { status: 200, headers: { "Content-Type": "application/json" } },
                );
            }
            return new Response("{}", { status: 404 });
        }) as typeof fetch;

        const frontend = new WycoMcpFrontend({
            daemonUrl: "http://127.0.0.1:3000",
            sessionId: "sess_test_mcp",
            fetchImpl: mockFetch,
        });

        const listReply = await frontend.handleRequest({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/list",
        });
        const tools = (listReply?.result as { tools: Array<{ name: string }> }).tools;
        assert.deepEqual(
            tools.map((t) => t.name),
            [
                "wyco.catalogue",
                "wyco.plan_app",
                "wyco.submit_source",
                "wyco.invoke",
                "wyco.exposure_status",
            ],
        );

        const viewOnlyReply = await frontend.handleRequest({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: {
                name: "wyco.invoke",
                arguments: {
                    capability_id: "nas.shares.list",
                    channel: "view_only",
                    purpose: "show user private shares",
                },
            },
        });

        const rawReplyText = JSON.stringify(viewOnlyReply);
        assert.doesNotMatch(rawReplyText, /secret-share/);
        assert.doesNotMatch(rawReplyText, /\/mnt\/private/);
        assert.match(rawReplyText, /"bytes_to_agent":0/);
        assert.match(rawReplyText, /\/view\/json/);
    });
});
