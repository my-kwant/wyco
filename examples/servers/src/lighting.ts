import { setTimeout as sleep } from "node:timers/promises";
import { control, createServer, fire, request, stream } from "@wyco/sdk";
import { z } from "zod";

const ip = () => {
    if (process.env.LIGHTING_PROXY_IP) {
        return process.env.LIGHTING_PROXY_IP
    }

    throw new Error(`[LIGHTING_PROXY_IP] not provided`);
}

/**
 * A Govee H618A light strip. It is not on the network: a relay on the host talks to it over
 * Bluetooth, and this source talks to the relay (relay/govee_relay.py).
 */
const HOST = (ip()).replace(/^https?:\/\//, "");
const RELAY = `http://${HOST}:${process.env.LIGHTING_PROXY_PORT || "8181"}`;

/** The relay gives up on Bluetooth after 30 seconds. Giving up before it would hide what became of the call. */
const RELAY_TIMEOUT_MS = 35_000;

type Rgb = [number, number, number];

/** Between two steps of an effect. Each step is a Bluetooth write, so not too short. */
const STEP_MS = 1000;
const STEPS_PER_COLOR = 5;
/** For changes made elsewhere, such as in the Govee app. */
const READ_EVERY_MS = 5000;
const SEGMENTS = 15;

const STILL_SCENES = {
    warm: { rgb: [255, 145, 55], brightness: 65 },
    focus: { rgb: [220, 240, 255], brightness: 90 },
    night: { rgb: [255, 70, 20], brightness: 15 },
    movie: { rgb: [60, 40, 160], brightness: 20 },
    ocean: { rgb: [0, 170, 255], brightness: 70 },
    crimson: { rgb: [220, 20, 45], brightness: 60 },
} satisfies Record<string, { rgb: Rgb; brightness: number }>;

const MOVING_SCENES = {
    aurora: { colors: [[0, 255, 140], [0, 160, 255], [140, 60, 255]], brightness: 70 },
    sunset: { colors: [[255, 90, 20], [255, 40, 90], [160, 30, 140]], brightness: 60 },
    fireplace: { colors: [[255, 80, 10], [255, 130, 30], [230, 50, 5]], brightness: 45 },
} satisfies Record<string, { colors: Rgb[]; brightness: number }>;

/** Each color covers a block of segments, and the blocks travel along the strip. */
const RAINBOW: Rgb[] = [[255, 0, 0], [255, 150, 0], [0, 220, 60], [0, 90, 255], [170, 0, 255]];

const Scene = z.enum([
    "warm", "focus", "night", "movie", "ocean", "crimson",
    "aurora", "sunset", "fireplace", "rainbow",
]);

const Brightness = z.number().int().min(0).max(100).describe("Percent");
const Channel = z.number().int().min(0).max(255);
const Color = z.object({ r: Channel, g: Channel, b: Channel });

const Light = z.object({
    on: z.boolean().nullable(),
    brightness: Brightness.nullable(),
    color: Color.nullable().describe("Null if it is white by temperature, or not one color"),
    kelvin: z.number().nullable(),
    segments: z.array(Color.nullable()).describe("The color of each part, from the start. Empty if not known"),
});

type Light = z.infer<typeof Light>;

/** What goes on by itself after a command, with all that it takes to go on with it later. */
const Effect = z.union([
    z.object({ scene: Scene, brightness: Brightness.optional() }),
    z.object({ fadeTo: Brightness, endsAt: z.number().describe("Unix time in milliseconds") }),
]);
type Effect = z.infer<typeof Effect>;

const State = Light.extend({
    running: z.string().nullable().describe('A moving scene or a fade, such as "aurora" or "fade"'),
    error: z.string().nullable().describe("Why the last scene or fade stopped early"),
});
type State = z.infer<typeof State>;

/** What the light last reported, or was set to since. */
let state: State = {
    on: null,
    brightness: null,
    color: null,
    kelvin: null,
    segments: [],
    running: null,
    error: null,
};
const watchers = new Set<() => void>();
let writes = 0;

function update(change: Partial<State>): void {
    const next = { ...state, ...change };
    if (JSON.stringify(next) === JSON.stringify(state)) {
        return;
    }
    state = next;
    for (const wake of watchers) wake();
}

async function relay(route: string, body?: object, signal?: AbortSignal): Promise<unknown> {
    const timeout = AbortSignal.timeout(RELAY_TIMEOUT_MS);
    const response = await fetch(`${RELAY}${route}`, {
        ...(body && {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
        }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const answer = (await response.json().catch(() => ({}))) as { error?: string };
    if (!response.ok) {
        throw new Error(answer.error ?? `The light relay responded with ${response.status}`);
    }
    return answer;
}

async function write(route: string, body: object, change: Partial<State>): Promise<void> {
    writes++;
    try {
        await relay(route, body);
        update(change);
    } finally {
        writes++;
    }
}

const setPower = (on: boolean) => write("/power", { on }, { on });
const setBrightness = (level: number) => write("/brightness", { level }, { brightness: level });
const setWhite = (kelvin: number) =>
    write("/color_temp", { kelvin }, { kelvin, color: null, segments: [] });

const setColor = ([r, g, b]: Rgb) => {
    const color = { r, g, b };
    return write("/color", color, { color, kelvin: null, segments: Array(SEGMENTS).fill(color) });
};

type Group = { indices: number[]; r: number; g: number; b: number; level?: number };

async function setSegments(groups: Group[]): Promise<void> {
    const segments = Array.from({ length: SEGMENTS }, (_, i) => state.segments[i] ?? null);
    for (const { indices, r, g, b } of groups) {
        for (const i of indices) segments[i] = { r, g, b };
    }
    await write("/segments", { groups }, { segments, color: null, kelvin: null });
}

/** Colors along the strip, with equal neighbours sent as one. A segment without one stays as it is. */
function groupsOf(colors: Array<Rgb | null>): Group[] {
    const groups: Group[] = [];
    for (const [i, color] of colors.entries()) {
        if (!color) {
            continue;
        }
        const [r, g, b] = color;
        const last = groups.at(-1);
        if (last?.indices.at(-1) === i - 1 && last.r === r && last.g === g && last.b === b) {
            last.indices.push(i);
        } else {
            groups.push({ indices: [i], r, g, b });
        }
    }
    return groups;
}

/** Asks the light itself. The answer is dropped if something was set meanwhile, as it may be older. */
async function read(signal?: AbortSignal): Promise<void> {
    const before = writes;
    const light = Light.parse(await relay("/state", undefined, signal));
    if (writes === before) {
        update(light);
    }
}

let newest = new AbortController();
let queue: Promise<unknown> = Promise.resolve();
let effect: { kind: Effect; done: Promise<void> } | null = null;

/** Sends one command after the other. A new one ends a running effect, and keeps older ones from starting one. */
function command(action: (signal: AbortSignal) => Promise<void>): Promise<void> {
    newest.abort();
    const { signal } = (newest = new AbortController());
    const done = queue.then(async () => {
        await effect?.done; // a step already on its way has to arrive first
        effect = null;
        update({ running: null, error: null });
        await action(signal);
    });
    queue = done.catch(() => {});
    return done;
}

/** Goes on after the call that started it has returned, until the next command. */
function start(kind: Effect, signal: AbortSignal, run: () => Promise<void>): void {
    if (signal.aborted) {
        return;
    }
    update({ running: "scene" in kind ? kind.scene : "fade" });
    const done = run().then(
        () => stop(null),
        (err: unknown) => {
            if (!signal.aborted) {
                stop(err instanceof Error ? err.message : String(err));
            }
        },
    );
    effect = { kind, done };
}

function stop(error: string | null): void {
    effect = null;
    update({ running: null, error });
}

const mix = (from: number, to: number, part: number) => Math.round(from + (to - from) * part);
const mixColors = (a: Rgb, b: Rgb, part: number): Rgb => [
    mix(a[0], b[0], part),
    mix(a[1], b[1], part),
    mix(a[2], b[2], part),
];

async function showScene(name: z.infer<typeof Scene>, brightness: number | undefined, signal: AbortSignal) {
    if (name === "rainbow") {
        const block = SEGMENTS / RAINBOW.length;
        const show = (step: number) =>
            setSegments(
                groupsOf(
                    Array.from({ length: SEGMENTS }, (_, i) => RAINBOW[Math.floor(((i + step) % SEGMENTS) / block)]!),
                ),
            );
        await setPower(true);
        await setBrightness(brightness ?? 60);
        await show(0);
        start({ scene: name, brightness }, signal, async () => {
            for (let step = 1; ; step++) {
                await sleep(STEP_MS, undefined, { signal });
                await show(step);
            }
        });
        return;
    }

    const moving = name in MOVING_SCENES;
    const scene = { ...STILL_SCENES, ...MOVING_SCENES }[name];
    const colors: Rgb[] = "colors" in scene ? (scene.colors as Rgb[]) : [scene.rgb as Rgb];
    await setPower(true);
    await setBrightness(brightness ?? scene.brightness);
    await setColor(colors[0]!);
    if (!moving) {
        return;
    }

    start({ scene: name, brightness }, signal, async () => {
        for (let step = 1; ; step++) {
            await sleep(STEP_MS, undefined, { signal });
            const at = Math.floor(step / STEPS_PER_COLOR);
            const from = colors[at % colors.length]!;
            const to = colors[(at + 1) % colors.length]!;
            await setColor(mixColors(from, to, (step % STEPS_PER_COLOR) / STEPS_PER_COLOR));
        }
    });
}

/** From the brightness that it has now. */
function fadeTo(to: number, endsAt: number, signal: AbortSignal): void {
    const from = state.brightness ?? to;
    start({ fadeTo: to, endsAt }, signal, async () => {
        const total = Math.max(0, endsAt - Date.now());
        const steps = Math.max(1, Math.min(Math.abs(to - from), Math.floor(total / STEP_MS)));
        for (let step = 1; step <= steps; step++) {
            await sleep(total / steps, undefined, { signal });
            await setBrightness(mix(from, to, step / steps));
        }
        if (to === 0) {
            await setPower(false);
        }
    });
}

/** Sets all that is known of it. */
async function show({ on, brightness, color, kelvin, segments }: Light): Promise<void> {
    if (on === false && state.on === false) {
        return;
    }
    if (on) {
        await setPower(true);
    }
    if (color) {
        await setColor([color.r, color.g, color.b]);
    } else if (kelvin !== null) {
        await setWhite(kelvin);
    } else if (segments.some((segment) => segment !== null)) {
        await setSegments(groupsOf(segments.map((segment) => segment && [segment.r, segment.g, segment.b])));
    }
    if (brightness !== null) {
        await setBrightness(brightness);
    }
    if (on === false) {
        await setPower(false);
    }
}

const lighting = createServer("lighting", { description: "The Govee light strip", version: "0.1.0" });

lighting.register(
    request("status", {
        description: "Whether the light relay can be reached, and which light it controls",
        output: z.object({
            model: z.string().nullable(),
            connected: z.boolean().nullable().describe("Over Bluetooth. Null if the relay doesn't say"),
            capabilities: z.array(z.string()).describe("Empty if the relay doesn't say"),
        }),
        handler: async ({ signal }) => {
            const { sku, ok, capabilities } = z
                .object({
                    sku: z.string().optional(),
                    ok: z.boolean().optional(),
                    capabilities: z.array(z.string()).default([]),
                })
                .parse(await relay("/status", undefined, signal));
            return { model: sku ?? null, connected: ok ?? null, capabilities };
        },
    }),
);

lighting.register(
    stream("state", {
        description:
            "How the light is set, now and after every change. Changes made elsewhere, such as in the Govee app, take a few seconds. Fails if the light can't be read.",
        output: State,
        handler: async function* ({ signal }) {
            let wake = () => {};
            const notify = () => wake();
            watchers.add(notify);
            signal.addEventListener("abort", notify);
            try {
                await read(signal);
                let sent: State | undefined;
                while (!signal.aborted) {
                    if (sent !== state) {
                        sent = state;
                        yield sent;
                        continue;
                    }
                    const changed = await new Promise<boolean>((resolve) => {
                        const timer = setTimeout(() => resolve(false), READ_EVERY_MS);
                        wake = () => {
                            clearTimeout(timer);
                            resolve(true);
                        };
                    });
                    // A running effect says itself what it sets
                    if (!changed && !state.running) {
                        await read(signal);
                    }
                }
            } finally {
                watchers.delete(notify);
                signal.removeEventListener("abort", notify);
            }
        },
    }),
);

lighting.register(
    control({
        device: "the light",
        state: z.object({ light: Light, effect: Effect.nullable() }),
        save: ({ signal }) => {
            // After the commands before this one, and without ending an effect
            const saved = queue.then(async () => {
                if (!effect) {
                    await read(signal).catch((err: unknown) => {
                        // What was set last is close enough
                        if (state.on === null) {
                            throw err;
                        }
                    });
                }
                return { light: Light.parse(state), effect: effect?.kind ?? null };
            });
            queue = saved.catch(() => {});
            return saved;
        },
        restore: (_, { light, effect: saved }) =>
            command(async (signal) => {
                if (saved && "scene" in saved) {
                    await showScene(saved.scene, saved.brightness, signal);
                    return;
                }
                await show(light);
                if (saved) {
                    // It goes on from where it was, and still ends in time
                    fadeTo(saved.fadeTo, saved.endsAt, signal);
                }
            }),
    }),
);

lighting.register(
    fire("power", {
        description: "Turn the light on or off",
        effect: "mutating",
        input: z.object({ on: z.boolean() }),
        handler: (_, { on }) => command(() => setPower(on)),
    }),
);

lighting.register(
    fire("brightness", {
        description: "Set the brightness. Stops a moving scene or a fade.",
        effect: "mutating",
        input: z.object({ level: Brightness }),
        handler: (_, { level }) => command(() => setBrightness(level)),
    }),
);

lighting.register(
    fire("color", {
        description: "Turn the light on in one color",
        effect: "mutating",
        input: Color,
        handler: (_, { r, g, b }) =>
            command(async () => {
                await setPower(true);
                await setColor([r, g, b]);
            }),
    }),
);

lighting.register(
    fire("white", {
        description: "Turn the light on in white, from warm to cool",
        effect: "mutating",
        input: z.object({
            kelvin: z.number().int().min(2000).max(9000).describe("2700 is a warm bulb, 6500 is daylight"),
        }),
        handler: (_, { kelvin }) =>
            command(async () => {
                await setPower(true);
                await setWhite(kelvin);
            }),
    }),
);

lighting.register(
    fire("segments", {
        description:
            "Turn the light on with its own color for some of its 15 segments. The others stay as they are.",
        effect: "mutating",
        input: z.object({
            groups: z
                .array(
                    Color.extend({
                        indices: z
                            .array(z.number().int().min(0).max(SEGMENTS - 1))
                            .min(1)
                            .max(SEGMENTS)
                            .describe("Segments that get this color, 0 to 14 along the strip"),
                        level: Brightness.optional().describe("Percent, for these segments only"),
                    }),
                )
                .min(1)
                .max(SEGMENTS),
        }),
        handler: (_, { groups }) =>
            command(async () => {
                await setPower(true);
                await setSegments(groups);
            }),
    }),
);

lighting.register(
    fire("gradient", {
        description: "Turn the light on with colors that blend into each other along the strip",
        effect: "mutating",
        input: z.object({ colors: z.array(Color).min(2).max(5) }),
        handler: (_, { colors }) =>
            command(async () => {
                const stops = colors.map(({ r, g, b }): Rgb => [r, g, b]);
                const blended = Array.from({ length: SEGMENTS }, (_, i) => {
                    const at = (i / (SEGMENTS - 1)) * (stops.length - 1);
                    const from = Math.min(Math.floor(at), stops.length - 2);
                    return mixColors(stops[from]!, stops[from + 1]!, at - from);
                });
                await setPower(true);
                await setSegments(groupsOf(blended));
            }),
    }),
);

lighting.register(
    fire("scene", {
        description:
            "Turn the light on with a scene. aurora, sunset, fireplace and rainbow keep moving until the next command.",
        effect: "mutating",
        input: z.object({
            name: Scene,
            brightness: Brightness.optional().describe("Percent. Each scene has its own if left out"),
        }),
        handler: (_, { name, brightness }) =>
            command((signal) => showScene(name, brightness, signal)),
    }),
);

lighting.register(
    fire("fade", {
        description:
            "Change the brightness slowly, to wake up or fall asleep by. Returns at once, and any other command stops it. Fading to 0 turns the light off at the end.",
        effect: "mutating",
        input: z.object({
            from: Brightness.optional().describe("Percent. Left out: as it is now"),
            to: Brightness,
            minutes: z.number().min(0.1).max(120),
        }),
        handler: (_, { from, to, minutes }) =>
            command(async (signal) => {
                // Also for its color, in case an app interrupts the fade and it has to go on
                await read().catch((err: unknown) => {
                    if (from === undefined) {
                        throw err;
                    }
                });
                const first = from ?? (state.on === false ? 0 : state.brightness);
                if (first === null) {
                    throw new Error("The light did not say how bright it is. Say where to start with `from`.");
                }
                await setBrightness(first);
                await setPower(true);

                fadeTo(to, Date.now() + minutes * 60_000, signal);
            }),
    }),
);

await lighting.serve();
newest.abort(); // wyco has closed this source, and a moving scene would keep it alive
