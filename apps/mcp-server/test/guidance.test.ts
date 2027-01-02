import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MAX_DESCRIPTION_LENGTH, MAX_SUMMARY_LENGTH, type GuidePart } from "../dist/guidance.js";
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

/** The rules for one of the units in the answer to a plan. */
const guideOf = ({ guide }: { guide: GuidePart[] }, unitId: string): string =>
    guide.flatMap(({ units, rules }) => (units.includes(unitId) ? rules : [])).join("\n");

describe("What agents are told", () => {
    it("explains the units and the workspace before the agent plans", async () => {
        const { instructions } = await ask(frontendAnswering({}), "initialize");

        assert.match(instructions, /`screen`/);
        assert.match(instructions, /`background`/);
        assert.match(instructions, /tile/);
        assert.ok(instructions.length <= MAX_DESCRIPTION_LENGTH, `${instructions.length} characters`);

        const [firstParagraph] = instructions.split("\n\n");
        assert.ok(firstParagraph.length <= MAX_SUMMARY_LENGTH, `${firstParagraph.length} characters`);
        for (const tool of ["list_units", "catalogue", "plan_units", "try_unit", "submit_units"]) {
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
                })),
            );
            const { instructions } = await ask(frontendAnswering({ capabilities }), "initialize");
            assert.ok(instructions.length <= MAX_DESCRIPTION_LENGTH, `${instructions.length} characters`);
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

    it("sends each planned unit with a guide for what it is", async () => {
        const units = {
            panel: { manifest: { runs: "screen", uses: {} } },
            follower: { manifest: { runs: "screen", uses: { "hot-shares": { tier: "full" } } } },
            lever: { manifest: { runs: "screen", uses: { mode: { tier: "full", start: true } } } },
            "hot-shares": { manifest: { runs: "background", uses: { "nas.shares": { tier: "full" } } } },
            quote: { manifest: { runs: "background", uses: {}, input: {}, output: { shape: "request", schema: {} } } },
        };
        const planned = await call(frontendAnswering({ units }), "wyco.plan_units", { units: {} });

        assert.match(guideOf(planned, "panel"), /usually 396 to 636px wide/);
        assert.doesNotMatch(guideOf(planned, "panel"), /@wyco\/units/);
        assert.match(guideOf(planned, "follower"), /usually 396 to 636px wide/);
        assert.match(guideOf(planned, "follower"), /@wyco\/units/);
        assert.doesNotMatch(guideOf(planned, "follower"), /\.start\(\)/);
        assert.match(guideOf(planned, "lever"), /\.start\(\)/);
        assert.match(guideOf(planned, "hot-shares"), /returns an RxJS Observable/);
        assert.doesNotMatch(guideOf(planned, "hot-shares"), /@wyco\/units|px wide|: Input/);
        assert.match(guideOf(planned, "quote"), /: Input[\s\S]*The first value is the answer/);
        assert.doesNotMatch(guideOf(planned, "quote"), /last 100 values|switch it on/);

        const rules = planned.guide.flatMap((part: GuidePart) => part.rules);
        assert.equal(new Set(rules).size, rules.length);
    });

    it("says how to do without a part only to a unit that has an optional one", async () => {
        const guideWith = async (grant: object) => {
            const unit = { manifest: { purpose: "p", runs: "screen", uses: { "home.light": { tier: "full", ...grant } } } };
            return guideOf(await call(frontendAnswering({ units: { lamp: unit } }), "wyco.plan_units", { units: {} }), "lamp");
        };
        assert.match(await guideWith({ optional: true }), /undefined while the user has turned it off[\s\S]*scene\?\.\(/);
        assert.doesNotMatch(await guideWith({}), /turned it off/);
    });

    it("explains whose turn it is only for a unit that changes a device", async () => {
        const guideWith = async (declarations: string | null) => {
            const unit = { manifest: { purpose: "p", runs: "background", uses: {} }, declarations };
            return guideOf(await call(frontendAnswering({ units: { lamp: unit } }), "wyco.plan_units", { units: {} }), "lamp");
        };
        assert.match(await guideWith("    export function takeControl(): Observable<boolean>;"), /NOT_IN_CONTROL/);
        assert.doesNotMatch(await guideWith("    export function state(): Promise<string>;"), /NOT_IN_CONTROL/);
        assert.doesNotMatch(await guideWith(null), /NOT_IN_CONTROL/);
    });

    it("says that a program sets the light only for as long as it runs", async () => {
        const guideWith = async (manifest: object, declarations: string) => {
            const unit = { manifest: { purpose: "p", uses: {}, ...manifest }, declarations };
            return guideOf(await call(frontendAnswering({ units: { mode: unit } }), "wyco.plan_units", { units: {} }), "mode");
        };
        const light = "    export function takeControl(): Observable<boolean>;";
        const goesOn = /must not end after that/;
        assert.match(await guideWith({ runs: "background" }, light), goesOn);
        assert.doesNotMatch(await guideWith({ runs: "background" }, ""), goesOn);
        assert.doesNotMatch(await guideWith({ runs: "background", input: {} }, light), goesOn);
        assert.doesNotMatch(await guideWith({ runs: "screen" }, light), goesOn);

        // Only one that others can follow has something to send them
        const output = { shape: "stream", schema: {} };
        assert.match(await guideWith({ runs: "background", output }, light), /of\(\{ on: true \}\)/);
        assert.doesNotMatch(await guideWith({ runs: "background" }, light), /of\(\{ on: true \}\)/);

        const marksButtons = /pressed === name && mine/;
        assert.match(await guideWith({ runs: "screen" }, light), marksButtons);
        assert.doesNotMatch(await guideWith({ runs: "background" }, light), marksButtons);
    });

    it("switches a program, and says whose turn it is if the user has to decide", async () => {
        const sent: Array<[url: string, body: object]> = [];
        const frontendWith = (answer: object, status: number) =>
            new WycoMcpFrontend({
                daemonUrl: "http://127.0.0.1:3000",
                agentToken: "test-token",
                sessionId: "claude",
                fetchImpl: (async (url: string, init: RequestInit) => {
                    sent.push([url, JSON.parse(String(init.body)) as object]);
                    return new Response(JSON.stringify(answer), { status });
                }) as typeof fetch,
            });
        const args = { unit_id: "game mode", on: true, purpose: "Go into game mode" };
        const waiting = { status: "awaiting_approval", request_id: "r1" };
        const asked = await call(frontendWith(waiting, 202), "wyco.switch_unit", args);
        assert.equal(asked.request_id, "r1");
        assert.match(asked.next_step, /wyco\.collect/);
        const { unit_id: _, ...body } = args;
        assert.deepEqual(sent, [["http://127.0.0.1:3000/units/game%20mode/switch", { ...body, session_id: "claude" }]]);

        assert.deepEqual(await call(frontendWith({ status: "ok" }, 200), "wyco.switch_unit", args), { status: "ok" });
        const refused = { status: "error", code: "NOT_SWITCHABLE", message: "It is a view" };
        assert.deepEqual(await call(frontendWith(refused, 400), "wyco.switch_unit", args), refused);
    });

    it("names the units that the user has to approve", async () => {
        const submit = (updates: Record<string, string>) => {
            const units = Object.entries(updates).map(([id, update]) => [id, { update }]);
            const answer = { ok: true, units: Object.fromEntries(units) };
            return call(frontendAnswering(answer), "wyco.submit_units", { unit_ids: Object.keys(updates) });
        };

        const waiting = await submit({ panel: "active", "hot-shares": "awaiting_approval" });
        assert.match(waiting.next_step, /approve hot-shares in/);
        assert.match((await submit({ panel: "active" })).next_step, /nothing to approve/);
    });

    it("tries the code of one unit, and submits several without any", async () => {
        const sent: Array<[route: string, body: object]> = [];
        const frontend = new WycoMcpFrontend({
            daemonUrl: "http://127.0.0.1:3000",
            agentToken: "test-token",
            sessionId: "claude",
            fetchImpl: (async (url: string, init?: RequestInit) => {
                if (init?.method === "POST") {
                    sent.push([new URL(url).pathname, JSON.parse(String(init.body)) as object]);
                }
                return new Response(JSON.stringify({ ok: true, units: {} }));
            }) as typeof fetch,
        });
        const attempt = { source: "code", input: { days: 7 }, sample_data: { "nas.shares": [] }, clicks: ["Start"] };
        await call(frontend, "wyco.try_unit", { unit_id: "my panel", ...attempt });
        await call(frontend, "wyco.submit_units", { unit_ids: ["my panel", "shares"] });
        assert.deepEqual(sent, [
            ["/units/my%20panel/try", attempt],
            ["/units/submit", { unit_ids: ["my panel", "shares"], session_id: "claude" }],
        ]);

        // Some models write an object as text, and some of them leave out its end
        const asText = JSON.stringify(attempt.sample_data);
        await call(frontend, "wyco.try_unit", { unit_id: "my panel", ...attempt, sample_data: asText });
        assert.deepEqual(sent.at(-1)![1], attempt);
        const problemWith = async (name: string, args: object) => {
            const params = { name, arguments: args };
            const reply = await frontend.handleRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params });
            return (reply!.error as Error).message;
        };
        for (const text of [asText.slice(0, -2), "[]", "null", ""]) {
            const problem = await problemWith("wyco.try_unit", { unit_id: "my panel", sample_data: text });
            assert.match(problem, /^"sample_data" has to be an object, and not text/);
        }
        assert.match(await problemWith("wyco.try_unit", { edits: "" }), /^"unit_id" is missing/);
        assert.match(await problemWith("wyco.submit_units", {}), /^"unit_ids" is missing/);
        assert.equal(sent.length, 3);
    });

    it("says after each try that the user doesn't have it yet, and what comes next", async () => {
        const stepAfter = async (answer: object) => {
            return (await call(frontendAnswering(answer), "wyco.try_unit", { unit_id: "panel" })).next_step;
        };
        assert.match(await stepAfter({ ok: false, diagnostics: ["No"] }), /send only `edits`/);
        const drafts = ["shares", "panel"];
        assert.match(await stepAfter({ ok: true, drafts, without_code: ["shares"] }), /can't see this yet.* code of shares /);
        const done = await stepAfter({ ok: true, drafts });
        assert.match(done, /can't see this yet.*wyco\.submit_units with \{"unit_ids":\["shares","panel"\]\}/);
        assert.equal(await stepAfter({ ok: true }), undefined, "after only looking at what they have");
    });

    it("sends the picture of a view as an image, and not as text", async () => {
        const answer = { ok: true, view: { status: "ok", text: "Hi", screenshot: "cGljdHVyZQ==" } };
        const { content, structuredContent } = await ask(frontendAnswering(answer), "tools/call", {
            name: "wyco.try_unit",
            arguments: { unit_id: "panel", screenshot: true },
        });
        assert.deepEqual(content[1], { type: "image", data: "cGljdHVyZQ==", mimeType: "image/png" });
        assert.deepEqual(structuredContent, { ok: true, view: { status: "ok", text: "Hi" } });
        assert.doesNotMatch(content[0].text, /cGljdHVyZQ/);
    });

    it("sends one picture for each moment of a view that was watched", async () => {
        const moments = [{ at: 1 }, { at: 9 }];
        const answer = { ok: true, view: { status: "ok", moments, pictures: ["Zmlyc3Q=", "c2Vjb25k"] } };
        const { content, structuredContent } = await ask(frontendAnswering(answer), "tools/call", {
            name: "wyco.try_unit",
            arguments: { unit_id: "panel", screenshot: true, watch: [1, 9] },
        });
        assert.deepEqual(content.slice(1).map(({ data }: { data: string }) => data), ["Zmlyc3Q=", "c2Vjb25k"]);
        assert.deepEqual(structuredContent, { ok: true, view: { status: "ok", moments } });
    });

    it("sends the same as text, without indentation, which would only cost the agent context", async () => {
        const answer = { capabilities: [{ id: "host.telemetry", labels: [] }] };
        const { content, structuredContent } = await ask(frontendAnswering(answer), "tools/call", {
            name: "wyco.catalogue",
            arguments: {},
        });
        assert.equal(content[0].text, JSON.stringify(answer));
        assert.deepEqual(structuredContent, answer);
    });

    it("sends the guide with an existing unit too, and none with an error", async () => {
        const existing = frontendAnswering({ id: "a", manifest: { runs: "screen", uses: {} } });
        assert.ok((await call(existing, "wyco.get_unit", { unit_id: "a" })).guide.length > 0);

        const refused = await call(frontendAnswering({ error: "Unknown tier" }, 400), "wyco.plan_units", { units: {} });
        assert.equal(refused.error, "Unknown tier");
        assert.ok(!("units" in refused));
    });
});
