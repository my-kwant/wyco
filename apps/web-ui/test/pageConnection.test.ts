import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";

/** Stands in for the browser's `EventSource`. */
class FakeEvents {
    static last: FakeEvents;
    readonly CLOSED = 2;
    readonly url: string;
    readyState = 0;
    private readonly listeners = new Map<string, (event: { data: string }) => void>();

    constructor(url: string) {
        this.url = url;
        FakeEvents.last = this;
    }

    addEventListener(name: string, listener: (event: { data: string }) => void) {
        this.listeners.set(name, listener);
    }

    emit(name: string, data: object = {}) {
        this.listeners.get(name)?.({ data: JSON.stringify(data) });
    }

    close() {
        this.readyState = this.CLOSED;
    }
}

Object.assign(globalThis, { window: { location: { origin: "http://wyco" } }, EventSource: FakeEvents });
const { PageConnection, pageConnection } = await import("../src/pageConnection.ts");

// As it is while the shell is open
pageConnection.start(() => {}, {});
const events = FakeEvents.last;
beforeEach(() => events.emit("open"));

describe("A stream that a view follows", { timeout: 10_000 }, () => {
    afterEach(() => mock.reset());

    /** Asks for one. `says` is what wyco answers. */
    async function follow(says: object = { status: "ok" }) {
        const requests: string[] = [];
        let id = "";
        mock.method(globalThis, "fetch", async (url: string, { method, body }: { method: string; body?: string }) => {
            requests.push(`${method} ${url.replace("http://wyco", "")}`);
            id ||= (JSON.parse(body ?? "{}") as { stream_id: string }).stream_id;
            return Response.json(says);
        });
        const values: unknown[] = [];
        const abort = new AbortController();
        const params = { session_id: "ses", capability_id: "watch", input: {} };
        const result = pageConnection.invokeStream(params, ({ value }) => values.push(value), abort.signal);
        const hear = (event: object, of = id) => events.emit("stream", { stream_id: of, ...event });
        return { requests, values, result, abort, hear, id };
    }

    it("hears its own values over the page's connection, and how it ended", async () => {
        const [one, two] = [await follow(), await follow()];
        one.hear({ signal: { value: 1 } });
        two.hear({ signal: { value: 2 } });
        one.hear({ end: { status: "ok" } });
        two.hear({ end: { status: "error", code: "SESSION_ENDED", message: "updated" } });
        assert.deepEqual([one.values, two.values], [[1], [2]]);
        assert.equal((await one.result).status, "ok");
        const { code, wasOpen } = await two.result;
        assert.deepEqual([code, wasOpen], ["SESSION_ENDED", true]);
        assert.deepEqual(one.requests, ["POST /invoke/unit/stream"], "nothing is left to stop");
    });

    it("says why it didn't start", async () => {
        const { result } = await follow({ status: "error", code: "FORBIDDEN_CAPABILITY" });
        assert.deepEqual(await result, { status: "error", code: "FORBIDDEN_CAPABILITY" });
    });

    it("is stopped once the view gives up on it", async () => {
        const { requests, values, result, abort, hear, id } = await follow();
        abort.abort();
        await assert.rejects(result);
        hear({ signal: { value: "late" } });
        await new Promise(setImmediate);
        assert.deepEqual(values, []);
        assert.deepEqual(requests, ["POST /invoke/unit/stream", `DELETE /invoke/unit/stream/${id}`]);
    });

    it("is cut off with the connection, and is not taken for one that ended", async () => {
        const { result } = await follow();
        events.emit("error");
        await assert.rejects(result, /cut off/);

        // It may have asked while wyco still sent to the connection from before
        const early = await follow();
        events.emit("open");
        await assert.rejects(early.result, /cut off/);
    });
});

describe("The connection of the page", () => {
    it("tells those that wait for it whether it opens, and stays the same page", async () => {
        const opened: string[] = [];
        const page = new PageConnection("http://wyco");
        const stop = page.start(() => opened.push("open"), { units: () => opened.push("units") });
        const first = FakeEvents.last;
        const waiting = page.pageId();
        first.emit("error");
        await assert.rejects(waiting, /can't be reached/);
        first.emit("open");
        const id = await page.pageId();
        first.emit("units", {});
        assert.deepEqual(opened, ["open", "units"]);
        assert.equal(first.url, `http://wyco/events/sse?page=${id}`);
        stop();
        assert.equal(first.readyState, 2);
    });

    it("tries again after an answer that the browser gives up on", () => {
        mock.timers.enable({ apis: ["setTimeout"] });
        const page = new PageConnection("http://wyco");
        const stop = page.start(() => {}, {});
        const first = FakeEvents.last;
        first.emit("error");
        mock.timers.tick(3000);
        assert.equal(FakeEvents.last, first, "the browser does that itself");

        first.readyState = 2;
        first.emit("error");
        mock.timers.tick(3000);
        assert.notEqual(FakeEvents.last, first);
        assert.equal(FakeEvents.last.url, first.url);
        stop();
        mock.timers.reset();
    });
});
