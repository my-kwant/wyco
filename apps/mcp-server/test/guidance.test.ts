import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MAX_DESCRIPTION_LENGTH, MAX_SUMMARY_LENGTH } from "../dist/guidance.js";
import { WycoMcpFrontend } from "../dist/index.js";

/** A front-end whose daemon gives every request the same answer. */
function frontendAnswering(body: object, status = 200): WycoMcpFrontend {
    return new WycoMcpFrontend({
        daemonUrl: "http://127.0.0.1:3000",
        agentToken: "test-token",
        fetchImpl: (async () => new Response(JSON.stringify(body), { status })) as typeof fetch,
    });
}

async function ask(frontend: WycoMcpFrontend, method: string, params = {}): Promise<any> {
    const reply = await frontend.handleRequest({ jsonrpc: "2.0", id: 1, method, params });
    return reply?.result;
}

async function call(frontend: WycoMcpFrontend, name: string, args: object): Promise<any> {
    const result = await ask(frontend, "tools/call", { name, arguments: args });
    return result.structuredContent;
}

describe("What agents are told", () => {
    it("explains the components and the workspace before the agent plans", async () => {
        const { instructions } = await ask(frontendAnswering({}), "initialize");

        assert.match(instructions, /view\.tsx/);
        assert.match(instructions, /watcher\.ts/);
        assert.match(instructions, /tile/);
        assert.ok(instructions.length <= MAX_DESCRIPTION_LENGTH, `${instructions.length} characters`);

        const [firstParagraph] = instructions.split("\n\n");
        assert.ok(firstParagraph.length <= MAX_SUMMARY_LENGTH, `${firstParagraph.length} characters`);
        for (const tool of ["list_apps", "catalogue", "plan_app", "submit_source"]) {
            assert.ok(firstParagraph.includes(`wyco.${tool}`), tool);
        }
    });

    it("names the connected sources first, without what their servers say", async () => {
        const summaryFor = async (names: string[]) => {
            const capabilities = names.flatMap((name) =>
                ["read", "list"].map((tool) => ({
                    id: `${name}.${tool}`,
                    server_id: name,
                    description: "Written by the server",
                    labels: [],
                    effect: "none",
                })),
            );
            const { instructions } = await ask(frontendAnswering({ capabilities }), "initialize");
            assert.doesNotMatch(instructions, /Written by the server/);
            return instructions.split("\n\n")[0];
        };

        assert.match(await summaryFor(["nas", "finnhub"]), /Connected now: finnhub, nas\. /);
        assert.doesNotMatch(await summaryFor([]), /Connected/);

        const many = await summaryFor(Array.from({ length: 40 }, (_, i) => `server-${i + 10}`));
        assert.match(many, /Connected now: server-10, .* and \d+ more\. /);
        assert.ok(many.length <= MAX_SUMMARY_LENGTH, `${many.length} characters`);
    });

    it("connects without the names when wyco cannot be reached", async () => {
        const offline = new WycoMcpFrontend({
            daemonUrl: "http://127.0.0.1:3000",
            agentToken: "test-token",
            fetchImpl: (async () => {
                throw new Error("refused");
            }) as typeof fetch,
        });
        assert.match((await ask(offline, "initialize")).instructions, /^wyco lets you build/);
    });

    it("keeps every description short enough that clients do not cut it", async () => {
        const { tools } = await ask(frontendAnswering({ capabilities: [] }), "tools/list");

        for (const { name, description } of tools) {
            assert.ok(description.length <= MAX_DESCRIPTION_LENGTH, `${name}: ${description.length} characters`);
        }
    });

    it("sends a guide for each component the app has, and no other", async () => {
        const answerFor = (components: object) =>
            call(frontendAnswering({ manifest: { id: "a", components } }), "wyco.plan_app", {});

        const viewOnly = await answerFor({ view: {} });
        assert.deepEqual(Object.keys(viewOnly.guide), ["view"]);
        assert.doesNotMatch(viewOnly.guide.view.join("\n"), /watcher\$/);

        const both = await answerFor({ view: { allowed_streams: ["watcher"] }, watcher: { output_schema: {} } });
        assert.deepEqual(Object.keys(both.guide), ["view", "watcher"]);
        assert.match(both.guide.view.join("\n"), /usually 396 to 636px wide/);
        assert.match(both.guide.view.join("\n"), /watcher\$/);
    });

    it("sends the guide with an existing app too, and none with an error", async () => {
        const existing = frontendAnswering({ id: "a", manifest: { id: "a", components: { view: {} } } });
        assert.ok((await call(existing, "wyco.get_app", { app_id: "a" })).guide.view.length > 0);

        const refused = await call(frontendAnswering({ error: "Unknown tier" }, 400), "wyco.plan_app", {});
        assert.equal(refused.error, "Unknown tier");
        assert.ok(!("guide" in refused));
    });
});
