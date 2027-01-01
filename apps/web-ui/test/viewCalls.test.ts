import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { DaemonFrame } from "@wyco/core";
import { inControlId, startId, takeControlId, type ReportedPress } from "@wyco/core/shell";
import { ViewCalls, type CallResult, type CapabilityCall, type SendCall } from "../src/viewCalls.ts";
import { ViewSession } from "../src/viewSession.ts";

const CAPABILITIES = {
    read: { shape: "request" },
    write: { shape: "action", asks_when: "tainted" },
    watch: { shape: "stream" },
    /** A program that the view may start, which then does something. */
    deploy: { shape: "stream", asks_when: "tainted" },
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
    /** The press that the user made last, and one that the view's page hasn't reported yet. */
    press: ReportedPress | undefined;
    latePress: ReportedPress | undefined;
    /** Calls that ran. */
    readonly ran: string[] = [];
    /** Presses that wyco hears about without a call. */
    readonly reported: string[] = [];
    afterPress = () => {};
    /** The press that each call names. */
    readonly presses: unknown[] = [];
    readonly heard: string[] = [];
    readonly view: ViewCalls;
    private session: string | null = null;
    private sessions = 0;
    /** Ends every open stream, or cuts it off if there is no result. */
    private endStreams: Array<(result?: CallResult) => void> = [];

    constructor() {
        const once: SendCall<CapabilityCall> = async (call, onData, abort) => {
            this.presses.push(call.press);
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
        const stream: SendCall<CapabilityCall> = async ({ session_id, press }, onData, abort) => {
            this.presses.push(press);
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
            session: new ViewSession("unit", "key", { open, close: async () => {} }),
            presses: {
                recent: () => this.press,
                recentOrLate: async () => this.press ?? this.latePress,
                afterEach: (callback) => (this.afterPress = callback),
            },
            once,
            stream,
            capabilityOf: (id) => CAPABILITIES[id as keyof typeof CAPABILITIES],
            confirm: async () => true,
            send: (frame) => this.heard.push(textOf(frame)),
            reportPress: async (sessionId, { number }) => this.reported.push(`${sessionId} ${number}`),
        });
    }

    /** Every open stream is cut off. */
    stop() {
        this.isUp = false;
        this.session = null;
        this.endStreams.splice(0).forEach((end) => end());
    }

    /** The daemon still runs, and ends the session with everything in it. */
    endSession() {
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

    it("says that wyco is gone, and not that the unit was updated", async () => {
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
        for (const end of ["stop", "endSession"] as const) {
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

    it("follows again what wyco answers itself, although that is no capability", async () => {
        for (const id of [takeControlId("light"), inControlId("light"), startId("focus")]) {
            const world = new World();
            void world.view.invoke("1", id, {});
            await pass(0);
            world.stop();
            await pass(0);
            world.isUp = true;
            await pass(3000);
            assert.deepEqual(world.heard, ["live", "live"], id);
        }
    });

    it("says which press a call follows", async () => {
        const world = new World();
        await world.view.invoke("1", "write", {});
        const press = { number: 3, ms_ago: 20 };
        world.press = press;
        await world.view.invoke("2", "write", {});
        await world.view.invoke("3", "read", {});
        assert.deepEqual(world.presses, [undefined, press, press]);
    });

    it("tells wyco about a press only while the view follows takeControl()", async () => {
        const world = new World();
        world.press = { number: 1, ms_ago: 150 };
        void world.view.invoke("1", "watch", {});
        void world.view.invoke("3", inControlId("light"), {});
        await pass(0);
        world.afterPress();
        void world.view.invoke("2", takeControlId("light"), {});
        await pass(0);
        world.afterPress();
        await pass(0);
        assert.deepEqual(world.reported, ["ses_1 1"]);
        // It was a button that gives the light back
        world.view.cancel("2");
        world.afterPress();
        await pass(0);
        assert.deepEqual(world.reported, ["ses_1 1"]);
    });

    it("waits for a press that is reported late, but not to read a value once", async () => {
        const world = new World();
        const press = { number: 1, ms_ago: 60 };
        world.latePress = press;
        await world.view.invoke("1", "read", {});
        void world.view.invoke("2", "light.control", {});
        await pass(0);
        await world.view.invoke("3", "write", {});
        assert.deepEqual(world.presses, [undefined, press, press]);
    });

    it("says that the unit was updated once the daemon refuses", async () => {
        const world = new World();
        world.isOutdated = true;
        await world.view.invoke("1", "read", {});
        assert.deepEqual(world.heard, [UPDATED]);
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
        await pass(10_000);
        world.isUp = true;
        await pass(10_000);
        assert.deepEqual(world.heard, ["live"]);
    });

    it("starts a stream again with a new session whenever its own ends", async () => {
        const world = new World();
        void world.view.invoke("1", "watch", {});
        await pass(0);
        for (const _ of [1, 2]) {
            world.endSession();
            await pass(0);
        }
        assert.deepEqual(world.heard, ["live", "live", "live"]);
    });

    it("leaves the last value on screen if the unit was updated meanwhile", async () => {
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
        void world.view.invoke("2", "watch", {});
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
