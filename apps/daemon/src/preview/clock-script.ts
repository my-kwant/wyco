import { START } from "./sample.js";

/** Time passes in parts this long while something moves, in milliseconds. */
const SLICE_MS = 50;

/**
 * Runs in the view's frame before everything else, and only in a view that is watched over time. Kept as
 * text, like the other scripts for the browser. Time stands still until the page around the frame lets some
 * of it pass, and then all that the view can tell time by goes on together: timers, dates, animation frames,
 * and animations and transitions in CSS. Made-up values arrive at their time, in the same order every time.
 */
export const CLOCK = `(() => {
    const SLICE = ${SLICE_MS};
    const START = ${START};
    const RealDate = Date;

    let now = 0;
    let lastId = 0;
    const timers = new Map();
    let frames = new Map();

    // Timers and dates

    // At least a millisecond, or a timer that sets itself again would keep time from passing
    const addTimer = (run, delay, repeats, args) => {
        const wait = Math.max(1, Number(delay) || 0);
        timers.set(++lastId, { run, args, at: now + wait, every: repeats ? wait : 0 });
        return lastId;
    };
    globalThis.setTimeout = (run, delay, ...args) => addTimer(run, delay, false, args);
    globalThis.setInterval = (run, delay, ...args) => addTimer(run, delay, true, args);
    globalThis.clearTimeout = globalThis.clearInterval = (id) => void timers.delete(id);

    globalThis.requestAnimationFrame = (run) => {
        frames.set(++lastId, run);
        return lastId;
    };
    globalThis.cancelAnimationFrame = (id) => void frames.delete(id);

    performance.now = () => now;
    globalThis.Date = new Proxy(RealDate, {
        construct: (target, args, made) => Reflect.construct(target, args.length > 0 ? args : [START + now], made),
        apply: () => new RealDate(START + now).toString(),
        get: (target, key) => (key === "now" ? () => START + now : Reflect.get(target, key)),
    });

    // The view's code, and what it sends

    const loaded = new Promise((resolve) => {
        document.addEventListener("load", (event) => event.target.type === "module" && resolve(), true);
    });

    let port = null;
    let sent = 0;
    Object.defineProperty(globalThis, "__wycoPort", {
        get: () => port,
        set: (next) => {
            port = next;
            const send = port.postMessage.bind(port);
            port.postMessage = (message) => {
                sent++;
                send(message);
            };
        },
    });

    // Passing time

    /** Lets React draw, which waits for a message and not for a timer. */
    const turn = () => new Promise((resolve) => {
        const channel = new MessageChannel();
        channel.port1.onmessage = () => {
            channel.port1.close();
            resolve();
        };
        channel.port2.postMessage(null);
    });
    const settle = async () => {
        for (let i = 0; i < 3; i++) {
            await turn();
        }
    };

    const nextTimer = () => {
        let next = null;
        for (const [id, timer] of timers) {
            if (!next || timer.at < next.timer.at) {
                next = { id, timer };
            }
        }
        return next;
    };

    const guarded = (run, args) => {
        try {
            run(...args);
        } catch (error) {
            reportError(error);
        }
    };

    const runDue = (until, messages) => {
        for (;;) {
            const next = nextTimer();
            const message = messages[0];
            if (message && message.at <= until && (!next || message.at <= next.timer.at)) {
                messages.shift();
                now = Math.max(now, message.at);
                port.dispatchEvent(new MessageEvent("message", { data: message.data }));
                continue;
            }
            if (!next || next.timer.at > until) {
                return;
            }

            const { id, timer } = next;
            now = Math.max(now, timer.at);
            if (timer.every) {
                timer.at += timer.every;
            } else {
                timers.delete(id);
            }
            guarded(timer.run, timer.args);
        }
    };

    // By animation, how far it is. Each is held still, so that a picture shows one moment
    const held = new WeakMap();
    const moving = () => document.getAnimations().filter((animation) => {
        if (!held.has(animation) && animation.playState === "running") {
            animation.pause();
            animation.currentTime = 0;
            held.set(animation, 0);
        }
        return held.has(animation) && animation.playState !== "finished";
    });
    const move = (animations, passed) => {
        for (const animation of animations) {
            const at = held.get(animation) + passed;
            held.set(animation, at);
            if (at >= animation.effect.getComputedTiming().endTime) {
                animation.finish();
            } else {
                animation.currentTime = at;
            }
        }
    };

    const advance = async (to, messages) => {
        await loaded;
        await settle();
        while (now < to) {
            const animations = moving();
            const isStill = animations.length === 0 && frames.size === 0;
            const next = Math.min(nextTimer()?.timer.at ?? to, messages[0]?.at ?? to);
            const until = Math.min(to, isStill ? Math.max(now + 1, next) : now + SLICE);

            const before = now;
            runDue(until, messages);
            now = until;
            const due = frames;
            frames = new Map();
            for (const run of due.values()) {
                guarded(run, [now]);
            }
            move(animations, now - before);
            await settle();
        }
        // Holds what has just started
        moving();
    };

    addEventListener("message", async ({ data, source }) => {
        if (data && data.type === "wyco:advance") {
            await advance(data.to, data.messages);
            source.postMessage({ type: "wyco:advanced", id: data.id, sent }, "*");
        }
    });
})();`;
