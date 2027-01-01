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
        for (const tool of ["list_units", "catalogue", "plan_units", "submit_source"]) {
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
        const planned = await call(frontendAnswering({ units }), "wyco.plan_units", {});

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

    it("explains whose turn it is only for a unit that changes a device", async () => {
        const guideWith = async (declarations: string | null) => {
            const unit = { manifest: { purpose: "p", runs: "background", uses: {} }, declarations };
            return guideOf(await call(frontendAnswering({ units: { lamp: unit } }), "wyco.plan_units", {}), "lamp");
        };
        assert.match(await guideWith("    export function takeControl(): Observable<boolean>;"), /NOT_IN_CONTROL/);
        assert.doesNotMatch(await guideWith("    export function state(): Promise<string>;"), /NOT_IN_CONTROL/);
        assert.doesNotMatch(await guideWith(null), /NOT_IN_CONTROL/);
    });

    it("says that a program sets the light only for as long as it runs", async () => {
        const guideWith = async (manifest: object, declarations: string) => {
            const unit = { manifest: { purpose: "p", uses: {}, ...manifest }, declarations };
            return guideOf(await call(frontendAnswering({ units: { mode: unit } }), "wyco.plan_units", {}), "mode");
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
            return call(frontendAnswering(answer), "wyco.submit_source", { unit_id: "panel", source: "" });
        };

        const waiting = await submit({ panel: "active", "hot-shares": "awaiting_approval" });
        assert.match(waiting.next_step, /approve hot-shares in/);
        assert.match((await submit({ panel: "active" })).next_step, /nothing to approve/);
    });

    it("submits one unit, and others that have to change with it", async () => {
        const bodies: any[] = [];
        const frontend = new WycoMcpFrontend({
            daemonUrl: "http://127.0.0.1:3000",
            agentToken: "test-token",
            fetchImpl: (async (url: string, init?: RequestInit) => {
                if (url.endsWith("/units/source")) {
                    bodies.push(JSON.parse(String(init?.body)));
                }
                return new Response(JSON.stringify({ ok: true, units: {} }));
            }) as typeof fetch,
        });
        const panel = { source: "panel code", input: { days: 7 } };
        const shares = { source: "shares code" };
        await call(frontend, "wyco.submit_source", { unit_id: "panel", ...panel });
        await call(frontend, "wyco.submit_source", { unit_id: "panel", ...panel, with: { "hot-shares": shares } });

        assert.deepEqual(bodies.map(({ units }) => units), [{ panel }, { panel, "hot-shares": shares }]);

        // Some models write an object as text, and some of them leave out its end
        const asText = JSON.stringify({ "hot-shares": shares });
        await call(frontend, "wyco.submit_source", { unit_id: "panel", ...panel, with: asText });
        assert.deepEqual(bodies.at(-1)!.units, { panel, "hot-shares": shares });
        for (const text of [asText.slice(0, -2), "[]", "null", ""]) {
            const args = { name: "wyco.submit_source", arguments: { unit_id: "panel", ...panel, with: text } };
            const reply = await frontend.handleRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: args });
            assert.match((reply!.error as Error).message, /^"with" has to be an object, and not text/);
        }
        assert.equal(bodies.length, 3);
    });

    it("says how to go on once code was refused, unless none was kept", async () => {
        const submit = (answer: object) =>
            call(frontendAnswering({ ok: false, ...answer }, 400), "wyco.submit_source", { unit_id: "a", edits: "" });
        assert.match((await submit({ kept: true })).next_step, /send only edits[\s\S]*sent an input, send it again/);
        assert.equal((await submit({})).next_step, undefined);
    });

    it("sends the guide with an existing unit too, and none with an error", async () => {
        const existing = frontendAnswering({ id: "a", manifest: { runs: "screen", uses: {} } });
        assert.ok((await call(existing, "wyco.get_unit", { unit_id: "a" })).guide.length > 0);

        const refused = await call(frontendAnswering({ error: "Unknown tier" }, 400), "wyco.plan_units", {});
        assert.equal(refused.error, "Unknown tier");
        assert.ok(!("units" in refused));
    });
});
