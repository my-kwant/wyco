import { setTimeout as sleep } from "node:timers/promises";
import { action, createServer, request, stream } from "@wyco/sdk";
import { XMLParser } from "fast-xml-parser";
import { z } from "zod";

/** A Roku TV or player, over its External Control Protocol (plain HTTP on port 8060). */
const roku = createServer("roku", { description: "The Roku television", version: "0.1.0" });

/** What each key is called in the protocol. */
const KEYS = {
    home: "Home",
    back: "Back",
    up: "Up",
    down: "Down",
    left: "Left",
    right: "Right",
    select: "Select",
    play: "Play", // also pauses
    rewind: "Rev",
    forward: "Fwd",
    replay: "InstantReplay",
    info: "Info",
    search: "Search",
    enter: "Enter",
    backspace: "Backspace",
    volume_up: "VolumeUp",
    volume_down: "VolumeDown",
    mute: "VolumeMute",
    channel_up: "ChannelUp",
    channel_down: "ChannelDown",
    hdmi1: "InputHDMI1",
    hdmi2: "InputHDMI2",
    hdmi3: "InputHDMI3",
    hdmi4: "InputHDMI4",
    tuner: "InputTuner",
    find_remote: "FindRemote",
} as const;
type Key = keyof typeof KEYS;
const Key = z.enum(Object.keys(KEYS) as [Key, ...Key[]]);

const baseUrl = () => {
    const ip = process.env.ROKU_IP;
    if (!ip) {
        throw new Error("ROKU_IP is not set");
    }
    return `http://${ip}:${process.env.ROKU_PORT || 8060}`;
};

const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "",
    parseTagValue: false, // an app can be called "2048"
    isArray: (_, path) => String(path) === "apps.app",
});

async function send(method: "GET" | "POST", path: string, signal: AbortSignal): Promise<string> {
    const response = await fetch(`${baseUrl()}${path}`, {
        method,
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    if (response.status === 403) {
        throw new Error(
            "The Roku refused this. On the TV, look for Settings > System > Advanced system settings > Control by mobile apps, and set network access to Enabled.",
        );
    }
    if (!response.ok) {
        throw new Error(`The Roku responded with ${response.status}`);
    }
    return response.text();
}

const query = async (path: string, signal: AbortSignal): Promise<unknown> =>
    parser.parse(await send("GET", `/query/${path}`, signal));

const press = (key: string, signal: AbortSignal) => send("POST", `/keypress/${key}`, signal);

/** What someone watches is private. */
const WATCHING = ["sensitive"] as const;

const App = z.object({ id: z.string(), name: z.string() });

/** An app without an ID is the home screen. */
const AppXml = z.union([
    z.string().transform((name) => ({ id: null, name })),
    z
        .object({ id: z.string().optional(), "#text": z.string().default("") })
        .transform((app) => ({ id: app.id ?? null, name: app["#text"] })),
]);

const ActiveAppXml = z.object({ "active-app": z.object({ app: AppXml }) });

const PlayerXml = z.object({
    player: z.object({
        state: z.string().default("none"),
        error: z.string().optional(),
        plugin: z.object({ name: z.string().optional() }).optional(),
        format: z.object({ captions: z.string().optional() }).optional(),
        position: z.string().optional(),
        duration: z.string().optional(),
        is_live: z.string().optional(),
    }),
});

const Player = z.object({
    state: z.string().describe('Such as "play", "pause", "buffer", "stop" or "close"'),
    app: z.string().nullable().describe("The app that plays"),
    positionSeconds: z.number().nullable(),
    durationSeconds: z.number().nullable(),
    isLive: z.boolean().nullable(),
    captions: z.string().nullable(),
    hasError: z.boolean(),
});

/** Times come as "6916 ms". */
function seconds(time: string | undefined): number | null {
    const ms = Number.parseInt(time ?? "", 10);
    return Number.isNaN(ms) ? null : Math.round(ms / 1000);
}

async function readPlayer(signal: AbortSignal): Promise<z.infer<typeof Player>> {
    const { player } = PlayerXml.parse(await query("media-player", signal));
    return {
        state: player.state,
        app: player.plugin?.name ?? null,
        positionSeconds: seconds(player.position),
        durationSeconds: seconds(player.duration),
        isLive: player.is_live === undefined ? null : player.is_live === "true",
        captions: player.format?.captions ?? null,
        hasError: player.error === "true",
    };
}

const ActiveApp = z.object({
    id: z.string().nullable().describe("Null on the home screen"),
    name: z.string(),
});

const readActiveApp = async (signal: AbortSignal) =>
    ActiveAppXml.parse(await query("active-app", signal))["active-app"].app;

roku.register(
    action("keypress", {
        description: "Press a key on the remote",
        asksWhen: "never",
        input: z.object({
            key: Key.describe("play also pauses"),
            times: z.number().int().min(1).max(20).default(1).describe("Such as 5 for volume_up"),
        }),
        handler: async ({ signal }, { key, times }) => {
            for (let i = 0; i < times; i++) {
                if (i > 0) {
                    await sleep(100, undefined, { signal });
                }
                await press(KEYS[key], signal);
            }
        },
    }),
);

roku.register(
    action("power", {
        description: "Turn the TV on or off. Turning it on needs Fast TV Start, or it can't be reached.",
        asksWhen: "never",
        input: z.object({ on: z.boolean() }),
        handler: async ({ signal }, { on }) => {
            await press(on ? "PowerOn" : "PowerOff", signal);
        },
    }),
);

roku.register(
    action("type-text", {
        description: "Type into the on-screen keyboard that is open, such as in a search",
        asksWhen: "never",
        input: z.object({ text: z.string().min(1).max(100) }),
        handler: async ({ signal }, { text }) => {
            for (const character of text) {
                await press(`Lit_${encodeURIComponent(character)}`, signal);
            }
        },
    }),
);

roku.register(
    request("apps", {
        description: "The apps installed on the TV, with the IDs to launch them",
        output: z.array(App),
        handler: async ({ signal }) => {
            const { apps } = z
                .object({ apps: z.object({ app: z.array(AppXml) }) })
                .parse(await query("apps", signal));
            return apps.app.flatMap(({ id, name }) => (id === null ? [] : [{ id, name }]));
        },
    }),
);

roku.register(
    action("launch", {
        description: "Open an app, by its ID from roku.apps",
        asksWhen: "never",
        input: z.object({
            appId: z.string().regex(/^[\w.-]+$/),
            content: z
                .object({
                    id: z.string().min(1).describe("The app's own ID for a film, episode or channel"),
                    type: z.enum(["movie", "episode", "season", "series", "shortFormVideo", "live"]),
                })
                .optional()
                .describe("Opens this directly, if the app supports it"),
        }),
        handler: async ({ signal }, { appId, content }) => {
            const search = content
                ? `?${new URLSearchParams({ contentId: content.id, mediaType: content.type })}`
                : "";
            await send("POST", `/launch/${appId}${search}`, signal);
        },
    }),
);

roku.register(
    request("active-app", {
        description: "The app that is open on the TV",
        labels: WATCHING,
        output: ActiveApp,
        handler: ({ signal }) => readActiveApp(signal),
    }),
);

roku.register(
    request("media-player-state", {
        description: "What the player is doing now. The Roku doesn't say which title plays.",
        labels: WATCHING,
        output: Player,
        handler: ({ signal }) => readPlayer(signal),
    }),
);

roku.register(
    stream("now-playing", {
        description: "The open app and the player, now and whenever something changes",
        labels: WATCHING,
        input: z.object({ pollIntervalMs: z.number().int().min(1000).max(60_000).default(2000) }),
        output: z.object({ app: ActiveApp, player: Player }),
        handler: async function* ({ signal }, { pollIntervalMs }) {
            try {
                let last = "";
                while (!signal.aborted) {
                    const [app, player] = await Promise.all([readActiveApp(signal), readPlayer(signal)]);
                    const now = { app, player };
                    const text = JSON.stringify(now);
                    if (text !== last) {
                        yield now;
                    }
                    last = text;
                    await sleep(pollIntervalMs, undefined, { signal });
                }
            } catch (err) {
                if (!signal.aborted) {
                    throw err;
                }
            }
        },
    }),
);

roku.register(
    request("device", {
        description: "The TV's name, model and software, and whether it is on",
        output: z.object({
            name: z.string(),
            model: z.string(),
            software: z.string(),
            isTv: z.boolean(),
            isOn: z.boolean(),
        }),
        handler: async ({ signal }) => {
            // It also holds serial numbers and network addresses, which stay here
            const { "device-info": info } = z
                .object({ "device-info": z.record(z.unknown()) })
                .parse(await query("device-info", signal));
            const text = (key: string) => String(info[key] ?? "");
            return {
                name: text("user-device-name") || text("friendly-device-name"),
                model: text("model-name"),
                software: text("software-version"),
                isTv: text("is-tv") === "true",
                isOn: text("power-mode") === "PowerOn",
            };
        },
    }),
);

await roku.serve();
