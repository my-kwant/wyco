import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";

Object.assign(globalThis, { window: { location: { origin: "http://wyco" } } });
const { followProgram, invokeAppStream, openViewSession } = await import("../src/api.ts");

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

/** The browser's, which reconnects by itself until it is refused. */
class FakeEventSource extends EventTarget {
    static readonly CLOSED = 2;
    static last: FakeEventSource;
    readonly url: string;
    readyState = 0;
    constructor(url: string) {
        super();
        this.url = url;
        FakeEventSource.last = this;
    }
    close() {
        this.readyState = FakeEventSource.CLOSED;
    }
    tell(event: Event, readyState: number) {
        this.readyState = readyState;
        this.dispatchEvent(event);
    }
}
Object.assign(globalThis, { EventSource: FakeEventSource });

describe("What the shell makes of the daemon's answers", { timeout: 10_000 }, () => {
    afterEach(() => mock.reset());

    it("tells a view that was replaced from a daemon that can't be reached", async () => {
        for (const status of [403, 404, 409]) {
            answer(JSON.stringify({ error: "no" }), status);
            assert.equal(await openViewSession("app", "key"), null);
        }
        // From the proxy of the development server, whose daemon is gone
        answer("", 500);
        await assert.rejects(openViewSession("app", "key"));
        mock.method(globalThis, "fetch", async () => {
            throw new TypeError("Failed to fetch");
        });
        await assert.rejects(openViewSession("app", "key"), /Failed to fetch/);
    });

    it("does not take a stream that was cut off for one that ended", async () => {
        const read = () => {
            const values: unknown[] = [];
            const params = { session_id: "ses", capability_id: "watch", input: {} };
            const result = invokeAppStream(params, ({ value }) => values.push(value), new AbortController().signal);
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

    it("follows a program until the daemon refuses", async () => {
        const values: unknown[] = [];
        const params = { session_id: "ses", stream_id: "watcher" };
        const result = followProgram(params, ({ value }) => values.push(value), new AbortController().signal);
        let hasEnded = false;
        void result.then(() => {
            hasEnded = true;
        });
        const es = FakeEventSource.last;
        assert.equal(es.url, "http://wyco/sessions/ses/streams/watcher/sse");
        es.tell(new Event("open"), 1);
        es.tell(new MessageEvent("data", { data: '{"value":1}' }), 1);
        // Lost, and the browser tries again
        es.tell(new Event("error"), 0);
        await new Promise(setImmediate);
        assert.equal(hasEnded, false);
        es.tell(new MessageEvent("data", { data: '{"value":2}' }), 1);
        es.tell(new Event("error"), FakeEventSource.CLOSED);
        assert.deepEqual(await result, { status: "error", code: "SESSION_ENDED", wasOpen: true });
        assert.deepEqual(values, [1, 2]);
    });

    it("lets go of the program when the view does, as a browser has few connections", () => {
        const abort = new AbortController();
        void followProgram({ session_id: "ses", stream_id: "watcher" }, () => {}, abort.signal);
        abort.abort();
        assert.equal(FakeEventSource.last.readyState, FakeEventSource.CLOSED);
    });
});
