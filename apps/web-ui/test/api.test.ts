import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";

Object.assign(globalThis, { window: { location: { origin: "http://wyco" } } });
const { isPageOutdated, openViewSession } = await import("../src/api.ts");

const answer = (body: BodyInit | null, status = 200) =>
    mock.method(globalThis, "fetch", async () => new Response(body, { status }));

describe("What the shell makes of the daemon's answers", { timeout: 10_000 }, () => {
    afterEach(() => mock.reset());

    it("tells a view that was replaced from a daemon that can't be reached", async () => {
        for (const status of [403, 404, 409]) {
            answer(JSON.stringify({ error: "no" }), status);
            assert.equal(await openViewSession("unit", "key", "page"), null);
        }
        // From the proxy of the development server, whose daemon is gone
        answer("", 500);
        await assert.rejects(openViewSession("unit", "key", "page"));
        mock.method(globalThis, "fetch", async () => {
            throw new TypeError("Failed to fetch");
        });
        await assert.rejects(openViewSession("unit", "key", "page"), /Failed to fetch/);
    });

    it("notices that wyco was updated while the page was open", async () => {
        const pageWith = (script: string) => `<script type="module" crossorigin src="${script}"></script>`;
        const open = (script: string | null) =>
            Object.assign(globalThis, {
                document: { querySelector: () => script && { getAttribute: () => script } },
            });

        open("/assets/index-old.js");
        answer(pageWith("/assets/index-old.js"));
        assert.equal(await isPageOutdated(), false);
        answer(pageWith("/assets/index-new.js"));
        assert.equal(await isPageOutdated(), true);
        // What wyco says while it can't serve the page tells nothing about its version
        answer("", 500);
        assert.equal(await isPageOutdated(), false);
        open(null);
        answer(pageWith("/assets/index-new.js"));
        assert.equal(await isPageOutdated(), false);
    });
});
