import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { DaemonFrame } from "@wyco/core";
import { ViewCalls, type CallResult, type SendCall } from "../src/viewCalls.ts";
import { ViewSession } from "../src/viewSession.ts";

const CAPABILITIES = {
    read: { shape: "request", effect: "none" },
    write: { shape: "request", effect: "mutating" },
    watch: { shape: "stream", effect: "none" },
    deploy: { shape: "stream", effect: "mutating" },
} as const;

const ENDED: CallResult = { status: "error", code: "SESSION_ENDED" };
const UPDATED = "SESSION_ENDED: This app was updated. Reload it to continue.";
const GONE = "UNREACHABLE: wyco isn't responding. Try again in a moment.";
const OUTCOME_UNKNOWN = "OUTCOME_UNKNOWN: wyco can't tell whether this was done. Check before you try again.";

/** One open view, and a daemon that can go away and come back. */
class World {
    isUp = true;
    /** The daemon stops in the middle of the next call. */
    stopsHalfway = false;
    /** Calls take forever. */
    isSlow = false;
    isOutdated = false;
    asks = false;
    /** Calls that ran. */
    readonly ran: string[] = [];
    readonly heard: string[] = [];
    readonly view: ViewCalls;
    private session: string | null = null;
    private sessions = 0;
    /** Ends every open stream, or cuts it off if there is no result. */
    private endStreams: Array<(result?: CallResult) => void> = [];

    constructor() {
        const once: SendCall<{ capability_id: string; confirmation_id?: string }> = async (call, onData, abort) => {
            this.reach();
            if (this.isSlow) {
                return aborted(abort);
            }
            if (call.session_id !== this.session) {
                return ENDED;
            }
            if (this.asks && !call.confirmation_id) {
                return { status: "awaiting_approval", required_confirmation: "per_invocation", request_id: "req" };
            }
            this.ran.push(call.capability_id);
            this.isUp = !this.stopsHalfway;
            this.reach();
            onData({ value: "value", sources: [], timestamp: 0 });
            return { status: "ok" };
        };
        const stream: SendCall<object> = async ({ session_id }, onData, abort) => {
            this.reach();
            if (session_id !== this.session) {
                return ENDED;
            }
            onData({ value: "live", sources: [], timestamp: 0 });
            return new Promise((resolve, reject) => {
                this.endStreams.push((result) => (result ? resolve(result) : reject(new TypeError())));
                aborted(abort).catch(reject);
            });
        };

        const open = async () => {
            this.reach();
            if (this.isOutdated) {
                return null;
            }
            this.session = `ses_${++this.sessions}`;
            return this.session;
        };
        this.view = new ViewCalls({
            session: new ViewSession("app", "key", { open, close: async () => {} }),
            once,
            stream,
            follow: stream,
            capabilityOf: (id) => CAPABILITIES[id as keyof typeof CAPABILITIES],
            confirm: async () => true,
            send: (frame) => this.heard.push(textOf(frame)),
        });
    }

    /** Streams of capabilities are cut off. The browser reconnects a program's by itself. */
    stop() {
        this.isUp = false;
        this.session = null;
        this.endStreams.splice(0).forEach((end) => end());
    }

    /** What the browser is told once it has reconnected to a daemon that was restarted. */
    refuseStreams() {
        this.session = null;
        this.endStreams.splice(0).forEach((end) => end({ ...ENDED, wasOpen: true }));
    }

    private reach() {
        if (!this.isUp) {
            throw new TypeError("Failed to fetch");
        }
    }
}

/** Like `fetch`, which rejects once it is aborted. */
function aborted(signal: AbortSignal): Promise<never> {
    return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason));
    });
}

function textOf(frame: DaemonFrame): string {
    if (frame.type === "data") {
        return String(frame.signal.value);
    }
    return frame.type === "error" ? `${frame.code}: ${frame.message}` : frame.type;
}

async function pass(ms: number) {
    await new Promise(setImmediate);
    mock.timers.tick(ms);
    await new Promise(setImmediate);
}

describe("Calls of a view while wyco is away", { timeout: 10_000 }, () => {
    beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
    afterEach(() => mock.timers.reset());

    it("says that wyco is gone, and not that the app was updated", async () => {
        const world = new World();
        world.isUp = false;
        for (const name of ["read", "write", "deploy"]) {
            await world.view.invoke(name, name, {});
        }
        // Nothing was sent, so nothing was done
        assert.deepEqual(world.heard.splice(0), [GONE, GONE, GONE]);

        // The view may simply ask again
        world.isUp = true;
        await world.view.invoke("2", "read", {});
        assert.deepEqual(world.heard, ["value", "complete"]);
    });

    it("does not say that an action did not run, and does not repeat it", async () => {
        const world = new World();
        world.stopsHalfway = true;
        void world.view.invoke("1", "write", {});
        await pass(0);
        world.isUp = true;
        await pass(60_000);
        assert.deepEqual(world.heard, [OUTCOME_UNKNOWN]);
        assert.deepEqual(world.ran, ["write"]);
    });

    it("does not repeat a stream that changes something either", async () => {
        for (const end of ["stop", "refuseStreams"] as const) {
            const world = new World();
            void world.view.invoke("1", "deploy", {});
            await pass(0);
            world[end]();
            await pass(0);
            world.isUp = true;
            await pass(60_000);
            assert.deepEqual(world.heard, ["live", OUTCOME_UNKNOWN], end);
        }
    });

    it("says that the app was updated once the daemon refuses", async () => {
        const world = new World();
        world.isOutdated = true;
        await world.view.invoke("1", "read", {});
        await world.view.follow("2", "watcher");
        assert.deepEqual(world.heard, [UPDATED, UPDATED]);
    });

    it("sends a call again with a new session after a restart, and asks the user again", async () => {
        const world = new World();
        world.asks = true;
        await world.view.invoke("1", "write", {});
        world.stop();
        world.isUp = true;
        await world.view.invoke("2", "write", {});
        const once = ["status", "value", "complete"];
        assert.deepEqual(world.heard, [...once, ...once]);
        assert.deepEqual(world.ran, ["write", "write"]);
    });

    it("starts a stream again whenever wyco is back, and says nothing to the view", async () => {
        const world = new World();
        void world.view.invoke("1", "watch", {});
        await pass(0);
        for (const restart of [1, 2]) {
            world.stop();
            await pass(10_000);
            assert.equal(world.heard.length, restart);
            world.isUp = true;
            await pass(10_000);
        }
        assert.deepEqual(world.heard, ["live", "live", "live"]);
    });

    it("starts a stream that the view asked for while wyco was away", async () => {
        const world = new World();
        world.isUp = false;
        void world.view.invoke("1", "watch", {});
        void world.view.follow("2", "watcher");
        await pass(10_000);
        world.isUp = true;
        await pass(10_000);
        assert.deepEqual(world.heard, ["live", "live"]);
    });

    it("follows the program with a new session after every restart", async () => {
        const world = new World();
        await world.view.invoke("1", "read", {});
        world.refuseStreams();
        // Its first connection is refused, because the session is from before the restart
        void world.view.follow("2", "watcher");
        await pass(0);
        world.refuseStreams();
        await pass(0);
        world.refuseStreams();
        await pass(0);
        assert.deepEqual(world.heard, ["value", "complete", "live", "live", "live"]);
    });

    it("leaves the last value on screen if the app was updated meanwhile", async () => {
        const world = new World();
        void world.view.invoke("1", "watch", {});
        await pass(0);
        world.stop();
        world.isOutdated = true;
        world.isUp = true;
        await pass(10_000);
        assert.deepEqual(world.heard, ["live"]);
    });

    it("says nothing about calls that the view gave up on, and stops trying", async () => {
        const world = new World();
        void world.view.invoke("1", "watch", {});
        void world.view.follow("2", "watcher");
        world.isSlow = true;
        void world.view.invoke("3", "read", {});
        await pass(0);
        world.view.cancel("1");
        world.view.cancel("3");
        world.stop();
        await pass(0);
        world.view.close();
        world.isUp = true;
        await pass(10_000);
        assert.deepEqual(world.heard, ["live", "live"]);
    });
});
