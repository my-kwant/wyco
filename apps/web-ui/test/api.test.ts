import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";

Object.assign(globalThis, { window: { location: { origin: "http://wyco" } } });
const { invokeStream, openViewSession } = await import("../src/api.ts");

const answer = (body: BodyInit | null, status = 200) =>
    mock.method(globalThis, "fetch", async () => new Response(body, { status }));

/** A body that ends after `text`, or breaks off. */
const bodyOf = (text: string, error?: Error) =>
    new ReadableStream({
        start(controller) {
            controller.enqueue(new TextEncoder().encode(text));
            if (!error) {
                controller.close();
            }
        },
        pull(controller) {
            controller.error(error);
        },
    });

describe("What the shell makes of the daemon's answers", { timeout: 10_000 }, () => {
    afterEach(() => mock.reset());

    it("tells a view that was replaced from a daemon that can't be reached", async () => {
        for (const status of [403, 404, 409]) {
            answer(JSON.stringify({ error: "no" }), status);
            assert.equal(await openViewSession("unit", "key"), null);
        }
        // From the proxy of the development server, whose daemon is gone
        answer("", 500);
        await assert.rejects(openViewSession("unit", "key"));
        mock.method(globalThis, "fetch", async () => {
            throw new TypeError("Failed to fetch");
        });
        await assert.rejects(openViewSession("unit", "key"), /Failed to fetch/);
    });

    it("does not take a stream that was cut off for one that ended", async () => {
        const read = () => {
            const values: unknown[] = [];
            const params = { session_id: "ses", capability_id: "watch", input: {} };
            const result = invokeStream(params, ({ value }) => values.push(value), new AbortController().signal);
            return { values, result };
        };
        const data = 'event: data\ndata: {"value":1}\n\n';

        answer(bodyOf(`${data}event: complete\ndata: {}\n\n`));
        const whole = read();
        assert.deepEqual(await whole.result, { status: "ok" });
        assert.deepEqual(whole.values, [1]);

        answer(bodyOf(data, new TypeError("network error")));
        await assert.rejects(read().result, /network error/);
        answer(bodyOf(data));
        await assert.rejects(read().result, /cut off/);
    });
});
