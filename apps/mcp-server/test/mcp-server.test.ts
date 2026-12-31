import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { WycoMcpFrontend } from "../dist/index.js";

describe("WycoMcpFrontend stdio MCP contract (M5 + M6)", () => {
    it("goes on after a line that is no message", async () => {
        const [input, answers] = [new PassThrough(), new PassThrough()];
        const got: any[] = [];
        answers.on("data", (line) => got.push(JSON.parse(String(line))));
        const serving = new WycoMcpFrontend({ daemonUrl: "http://127.0.0.1:1" }).serve(input, answers);
        input.end('null\n{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
        await serving;
        await new Promise(setImmediate);

        const [first, second] = got;
        assert.equal(first.error.code, -32700);
        assert.equal(second.id, 1);
    });

    it("lists core recall/planning tools, auto-exposes ONLY non-sensitive read-only capabilities, and enforces zero-byte view_only", async () => {
        const invokeBodies: Array<Record<string, unknown>> = [];
        const authHeaders: Array<string | null> = [];
        const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = String(input);
            authHeaders.push(new Headers(init?.headers).get("authorization"));
            const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;

            if (url.endsWith("/catalogue")) {
                return new Response(
                    JSON.stringify({
                        capabilities: [
                            {
                                id: "core.notify",
                                server_id: "core",
                                description: "Put a message in the user's inbox",
                                shape: "fire",
                                labels: [],
                                effect: "none",
                                input_schema: { type: "object", properties: {} },
                                output_schema: { type: "null" },
                                tiers: { full: { reduce: "full" } },
                                tier_order: ["full"],
                                attested: true,
                            },
                            {
                                id: "nas.shares.list",
                                server_id: "nas",
                                description: "Private NAS shares",
                                shape: "request",
                                labels: ["sensitive"],
                                effect: "none",
                                input_schema: { type: "object", properties: {} },
                                output_schema: {},
                                tiers: { full: { reduce: "full" } },
                                tier_order: ["full"],
                                attested: true,
                            },
                            {
                                id: "nas.service.restart",
                                server_id: "nas",
                                description: "Restart service",
                                shape: "fire",
                                labels: [],
                                effect: "destructive",
                                input_schema: { type: "object", properties: {} },
                                output_schema: {},
                                tiers: { full: { reduce: "full" } },
                                tier_order: ["full"],
                                attested: true,
                            },
                            {
                                id: "github.list_issues",
                                server_id: "github",
                                description: "Read public GitHub issues",
                                shape: "request",
                                labels: ["untrusted", "external"],
                                effect: "none",
                                input_schema: {
                                    type: "object",
                                    properties: { repo: { type: "string" } },
                                    required: ["repo"],
                                },
                                output_schema: {},
                                tiers: { full: { reduce: "full" } },
                                tier_order: ["full"],
                                attested: false,
                            },
                            {
                                id: "util.clock",
                                server_id: "util",
                                description: "Get local time",
                                shape: "request",
                                labels: [],
                                effect: "none",
                                input_schema: { type: "object", properties: {} },
                                output_schema: {},
                                tiers: { full: { reduce: "full" } },
                                tier_order: ["full"],
                                attested: true,
                            },
                            {
                                id: "util.zones",
                                server_id: "util",
                                description: "List time zones",
                                shape: "request",
                                labels: [],
                                effect: "none",
                                input_schema: { type: "object", properties: {} },
                                output_schema: {},
                                tiers: { count: { reduce: "count" }, full: { reduce: "full" } },
                                tier_order: ["count", "full"],
                                attested: true,
                            },
                        ],
                        attestation: { governed_capabilities: 5, ambient_warning: "honest", attested_at: 1 },
                    }),
                    { status: 200, headers: { "Content-Type": "application/json" } },
                );
            }
            if (url.endsWith("/invoke/agent")) {
                invokeBodies.push(body ?? {});
                if (body?.channel === "view_only") {
                    return new Response(
                        JSON.stringify({
                            status: "ok",
                            channel: "view_only",
                            signal: {
                                value: [{ name: "secret-share", mountPath: "/mnt/private" }],
                                sources: [{ capability_id: "nas.shares.list", disclosure_tier_id: "full", labels: ["sensitive"] }],
                                timestamp: 1,
                            },
                        }),
                        { status: 200, headers: { "Content-Type": "application/json" } },
                    );
                }
                return new Response(
                    JSON.stringify({
                        status: "ok",
                        channel: "agent",
                        signal: {
                            value: [{ number: 1, title: "Hello" }],
                            sources: [{ capability_id: String(body?.capability_id), disclosure_tier_id: "full", labels: ["untrusted"] }],
                            timestamp: 1,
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
            agentToken: "test-token",
            fetchImpl: mockFetch,
        });

        const listReply = await frontend.handleRequest({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/list",
        });
        const toolNames = (listReply?.result as { tools: Array<{ name: string }> }).tools.map(
            (t) => t.name,
        );

        // Core tools present
        assert.ok(toolNames.includes("wyco.catalogue"));
        assert.ok(toolNames.includes("wyco.list_units"));
        assert.ok(toolNames.includes("wyco.get_unit"));
        assert.ok(toolNames.includes("wyco.open_unit"));
        assert.ok(toolNames.includes("wyco.plan_units"));
        assert.ok(toolNames.includes("wyco.submit_source"));

        assert.ok(toolNames.includes("wyco.collect"));

        // Only local, non-sensitive, read-only tools are exposed directly
        assert.ok(toolNames.includes("cap.util.clock"));
        // With several tiers, the agent has to name one, which only wyco.invoke has a place for
        assert.ok(!toolNames.includes("cap.util.zones"));

        // Sensitive and destructive tools MUST NOT be auto-exposed directly!
        assert.ok(!toolNames.includes("cap.github.list_issues"));
        assert.ok(!toolNames.includes("cap.nas.shares.list"));
        assert.ok(!toolNames.includes("cap.nas.service.restart"));

        // It is for the code of units
        assert.ok(!toolNames.includes("cap.core.notify"));

        // Calling an auto-exposed tool routes through daemon /invoke/agent with the agent credential
        const directCall = await frontend.handleRequest({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: {
                name: "cap.util.clock",
                arguments: {},
            },
        });
        assert.ok(directCall);
        assert.equal(invokeBodies[0].capability_id, "util.clock");
        assert.equal(invokeBodies[0].session_id, "sess_test_mcp");
        assert.equal(invokeBodies[0].channel, "agent");
        assert.ok(authHeaders.every((h) => h === "Bearer test-token"));

        // Naming an unlisted tool directly is refused before reaching the daemon
        const unlisted = await frontend.handleRequest({
            jsonrpc: "2.0",
            id: 20,
            method: "tools/call",
            params: { name: "cap.nas.shares.list", arguments: {} },
        });
        assert.ok(unlisted && "error" in unlisted);
        assert.equal(invokeBodies.length, 1);

        // view_only strips payload (0 bytes returned to agent)
        const viewOnlyReply = await frontend.handleRequest({
            jsonrpc: "2.0",
            id: 3,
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
