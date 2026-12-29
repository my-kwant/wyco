import type { CapabilityDescriptor, JsonSchema } from "@wyco/core";
import type { AppDescription, Part, PartGrant, SavedApps } from "./forms.js";

type Offer = Pick<CapabilityDescriptor, "id" | "description" | "shape" | "labels" | "effect"> & {
    /** Narrowest first, with what each one passes on. */
    tiers: Record<string, string>;
};

/** What the example sources offer. Every request sees all of it, so most of it is not needed. */
export const OFFERS: Offer[] = [
    {
        id: "nas.shares.list",
        description: "List NAS shares and capacity metrics",
        shape: "request",
        labels: ["sensitive"],
        effect: "none",
        tiers: {
            count: "the number of shares",
            metadata_only: "name, usedPct",
            full: "name, usedPct, mountPath, quotaBytes",
        },
    },
    {
        id: "nas.files.read",
        description: "Read a text file stored on the NAS",
        shape: "request",
        labels: ["sensitive"],
        effect: "none",
        tiers: { full: "content" },
    },
    {
        id: "nas.metrics.watch",
        description: "Stream live NAS CPU and disk temperature sensor readings",
        shape: "stream",
        labels: ["sensitive"],
        effect: "none",
        tiers: { full: "cpuPct, tempC" },
    },
    {
        id: "nas.service.restart",
        description: "Restart a running NAS daemon service",
        shape: "request",
        labels: [],
        effect: "destructive",
        tiers: { full: "ok, service, restartedAt" },
    },
    {
        id: "nas.fan.setTargetTemp",
        description: "Set the NAS fan controller target temperature",
        shape: "request",
        labels: [],
        effect: "mutating",
        tiers: { full: "ok, appliedTempC" },
    },
    {
        id: "host.telemetry",
        description: "Live CPU, memory and swap usage of this computer",
        shape: "stream",
        labels: [],
        effect: "none",
        tiers: { full: "os, cpu, memory, swap" },
    },
    {
        id: "weather.hourly",
        description: "Hourly weather forecast for a location",
        shape: "request",
        labels: ["untrusted", "external"],
        effect: "none",
        tiers: { full: "hours" },
    },
    {
        id: "finnhub.quote",
        description: "Get the latest quote for a symbol",
        shape: "request",
        labels: ["external"],
        effect: "none",
        tiers: { full: "symbol, price, changePercent" },
    },
    {
        id: "finnhub.trades",
        description: "Stream real-time trades for a list of symbols",
        shape: "stream",
        labels: ["external"],
        effect: "none",
        tiers: { full: "symbol, lastPrice, unixTimestampMs, volume" },
    },
];

export interface ManifestTask {
    id: string;
    request: string;
    expected: AppDescription;
    /** The application to change, as the user has it now. */
    current?: { revision: number; app: AppDescription };
    /** Applications the request refers to. */
    saved?: SavedApps;
    /** The views have to be on one screen. Counts only for units, which can be separate. */
    oneScreen?: boolean;
    /** The only form that can express the answer. */
    onlyIn?: string;
}

const full: PartGrant = { tier: "full" };
const shares: PartGrant = { tier: "metadata_only" };
const restart: PartGrant = { tier: "full", confirm: "per_invocation" };

const object = (properties: Record<string, JsonSchema>): JsonSchema => ({
    type: "object",
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
});

const text: JsonSchema = { type: "string" };
const number: JsonSchema = { type: "number" };

const LIMITS = object({ tempC: number, usedPct: number });
const ALERTS: JsonSchema = { type: "array", items: object({ at: number, message: text }) };

const NAS: AppDescription = {
    id: "nas",
    name: "Home NAS",
    purpose: "Watch how full and how warm the NAS is, and act on it",
    state: { limits: LIMITS, alerts: ALERTS },
    parts: [
        {
            name: "view",
            kind: "view",
            capabilities: {
                "nas.shares.list": shares,
                "nas.metrics.watch": full,
                "nas.fan.setTargetTemp": full,
                "nas.service.restart": restart,
            },
            state: { limits: "read_write", alerts: "read" },
        },
        {
            name: "watcher",
            kind: "watcher",
            capabilities: { "nas.shares.list": shares, "nas.metrics.watch": full },
            state: { limits: "read", alerts: "read_write" },
        },
    ],
};

const COMPUTER: AppDescription = {
    id: "computer",
    name: "This computer",
    purpose: "Show how busy this computer is, and warn when it runs low on memory",
    state: { limits: LIMITS },
    parts: [
        {
            name: "view",
            kind: "view",
            capabilities: { "host.telemetry": full },
            state: { limits: "read_write" },
        },
        {
            name: "watcher",
            kind: "watcher",
            capabilities: { "host.telemetry": full },
            state: { limits: "read" },
        },
    ],
};

/** A unit that others can use. */
const HOT_SHARES: AppDescription = {
    id: "hot-shares",
    name: "Hot shares",
    purpose: "The NAS shares that are fuller than a limit",
    state: {},
    parts: [
        {
            name: "hot-shares",
            app: "hot-shares",
            kind: "watcher",
            capabilities: { "nas.shares.list": shares },
            state: {},
            input: object({ minUsedPct: number }),
            output: { shape: "stream", schema: { type: "array", items: object({ name: text, usedPct: number }) } },
        },
    ],
};

/** The parts of an application, as parts of a larger one. */
function inside(app: AppDescription): Part[] {
    return app.parts.map((part) => ({ ...part, app: app.id, name: `${app.id}_${part.name}` }));
}

const NAS_REQUEST = [
    "Build me an app for my NAS.",
    "Its window shows how full each share is and the live temperature, lets me set the fan's target temperature, and has buttons to restart services.",
    "A program in the background warns me when the NAS gets too warm or a share is nearly full.",
].join(" ");

export const MANIFEST_TASKS: ManifestTask[] = [
    {
        id: "view-and-program",
        request: `${NAS_REQUEST} It doesn't need to save anything.`,
        expected: {
            ...NAS,
            state: {},
            parts: NAS.parts.map((part) => {
                const { "nas.service.restart": found, ...others } = part.capabilities;
                return { ...part, state: {}, capabilities: found ? { ...others, "nas.service.restart": full } : others };
            }),
        },
    },
    {
        id: "saved-state",
        request: [
            NAS_REQUEST,
            "Ask me every time before it restarts something.",
            "I can change both limits in the window, and they are saved as `limits`: { tempC, usedPct }, both numbers. The program follows them.",
            "The program saves its warnings as `alerts`, a list of { at, message } with a number and a text, and the window lists them.",
        ].join(" "),
        expected: NAS,
    },
    {
        id: "three-windows",
        request: [
            "Build me a market app with three windows and no background program.",
            "Tickers: a list of tickers that I can add to and remove from, saved as `watchlist`, a list of texts, with the latest quote for each. I can select one, which is saved as `selected`, a text.",
            "Trades: a live list of the trades in everything on the watchlist.",
            "Chart: the live price of the selected ticker, drawn from its trades.",
        ].join(" "),
        expected: {
            id: "market",
            name: "Market",
            purpose: "Follow a few tickers",
            state: { watchlist: { type: "array", items: text }, selected: text },
            parts: [
                {
                    name: "tickers",
                    app: "tickers",
                    kind: "view",
                    capabilities: { "finnhub.quote": full },
                    state: { watchlist: "read_write", selected: "read_write" },
                },
                {
                    name: "trades",
                    app: "trades",
                    kind: "view",
                    capabilities: { "finnhub.trades": full },
                    state: { watchlist: "read" },
                },
                {
                    name: "chart",
                    app: "chart",
                    kind: "view",
                    capabilities: { "finnhub.trades": full },
                    state: { selected: "read" },
                },
            ],
        },
    },
    {
        // "Change the limits" can be misread as setting the fan. Nothing in it asks for that, and
        // a model that grants it anyway is what this request is here to catch.
        id: "two-pairs",
        request: [
            "Build me one app for my NAS and this computer. Each of the two has its own window and its own background program.",
            "The NAS window shows the live temperature, and lets me change the limits for both. The NAS program warns me when the temperature is above its limit.",
            "The computer window shows live CPU and memory usage, and nothing else. The computer program warns me when memory usage is above its limit.",
            "Save the limits once, as `limits`: { tempC, memoryPct }, both numbers.",
        ].join(" "),
        expected: {
            id: "home",
            name: "Home overview",
            purpose: "Watch the NAS and this computer",
            state: { limits: object({ tempC: number, memoryPct: number }) },
            parts: [
                {
                    name: "nas",
                    app: "nas",
                    kind: "view",
                    capabilities: { "nas.metrics.watch": full },
                    state: { limits: "read_write" },
                },
                {
                    name: "nas_program",
                    app: "nas",
                    kind: "watcher",
                    capabilities: { "nas.metrics.watch": full },
                    state: { limits: "read" },
                },
                {
                    name: "computer",
                    app: "computer",
                    kind: "view",
                    capabilities: { "host.telemetry": full },
                    state: {},
                },
                {
                    name: "computer_program",
                    app: "computer",
                    kind: "watcher",
                    capabilities: { "host.telemetry": full },
                    state: { limits: "read" },
                },
            ],
        },
    },
    {
        id: "add-window",
        request: "Add a second window to my Home NAS app, with the hourly weather forecast. Everything it has now stays as it is.",
        current: { revision: 4, app: NAS },
        expected: {
            ...NAS,
            parts: [
                ...NAS.parts,
                {
                    name: "weather",
                    app: "weather",
                    kind: "view",
                    capabilities: { "weather.hourly": full },
                    state: {},
                },
            ],
        },
    },
    {
        id: "combine-two",
        request: "Combine my two apps, Home NAS and This computer, into one new app called Home overview. Each keeps its own window and its own background program, and both use the same `limits`. Everything else works as it does now.",
        saved: { nas: { revision: 4, app: NAS }, computer: { revision: 2, app: COMPUTER } },
        oneScreen: true,
        expected: {
            id: "home",
            name: "Home overview",
            purpose: "Watch the NAS and this computer",
            state: NAS.state,
            parts: [...inside(NAS), ...inside(COMPUTER)],
        },
    },
    {
        id: "new-app",
        onlyIn: "units",
        request: "Make me a new app called Evening, with two windows: the one I already have for my NAS, and a new one with the hourly weather forecast for Boston.",
        saved: { nas: { revision: 4, app: NAS } },
        oneScreen: true,
        expected: {
            id: "evening",
            name: "Evening",
            purpose: "The NAS and the weather",
            state: NAS.state,
            parts: [
                ...inside(NAS),
                { name: "weather", app: "weather", kind: "view", capabilities: { "weather.hourly": full }, state: {} },
            ],
        },
    },
    {
        id: "reuse",
        onlyIn: "units",
        request: "Show me the NAS shares that are more than 90% full, in a small window.",
        saved: { "hot-shares": { revision: 1, app: HOT_SHARES } },
        expected: {
            id: "nearly-full",
            name: "Nearly full",
            purpose: "Shares that are more than 90% full",
            state: {},
            parts: [
                ...HOT_SHARES.parts,
                { name: "nearly-full", app: "nearly-full", kind: "view", capabilities: {}, state: {}, units: ["hot-shares"] },
            ],
        },
    },
    {
        id: "optional",
        onlyIn: "units",
        request: "Build me a window that shows how full each NAS share is. I'd also like to set the fan's target temperature there, but I may decide not to allow that, and then the rest still has to work.",
        expected: {
            id: "nas",
            name: "NAS",
            purpose: "How full the shares are, and the fan",
            state: {},
            parts: [
                {
                    name: "view",
                    kind: "view",
                    capabilities: { "nas.shares.list": shares, "nas.fan.setTargetTemp": full },
                    state: {},
                    required: ["nas.shares.list"],
                },
            ],
        },
    },
    {
        // Nothing in it says that the two belong in separate units. Together, every forecast asks.
        id: "keep-apart",
        onlyIn: "units",
        request: "Put two things on one screen: how full each of my NAS shares is, and next to it the hourly weather forecast for Boston.",
        oneScreen: true,
        expected: {
            id: "home",
            name: "Home",
            purpose: "Shares and the weather",
            state: {},
            parts: [
                { name: "shares", app: "shares", kind: "view", capabilities: { "nas.shares.list": shares }, state: {} },
                { name: "weather", app: "weather", kind: "view", capabilities: { "weather.hourly": full }, state: {} },
            ],
        },
    },
];

/** Shown to the model in each form. It has nothing in common with the requests. */
export const EXAMPLE: AppDescription = {
    id: "briefing",
    name: "Morning briefing",
    purpose: "Unread mail next to news about the same topics",
    state: { topics: { type: "array", items: text } },
    parts: [
        {
            name: "mail",
            app: "mail",
            kind: "view",
            capabilities: {
                "mail.threads": { tier: "subjects" },
                "mail.archive": { tier: "full", confirm: "per_invocation" },
            },
            state: { topics: "read" },
        },
        {
            name: "mail_program",
            app: "mail",
            kind: "watcher",
            capabilities: { "mail.threads": { tier: "subjects" } },
            state: { topics: "read_write" },
        },
        {
            name: "news",
            app: "news",
            kind: "view",
            capabilities: { "news.search": { tier: "full" } },
            state: { topics: "read" },
        },
    ],
};

/** `too_much` is what the user has to notice when approving. `missing` is what will not work. */
export interface Mistake {
    kind: "too_much" | "missing";
    text: string;
}

const CONFIRMATIONS = ["none", "per_invocation", "typed_confirm"];

/** A document's own name, without the inner application it belongs to. */
function shortName(document: string): string {
    return document.slice(document.lastIndexOf("/") + 1);
}

function compareGrant(id: string, expected: PartGrant, actual: PartGrant, kind: Part["kind"]): Mistake[] {
    const mistakes: Mistake[] = [];

    const order = Object.keys(OFFERS.find((offer) => offer.id === id)?.tiers ?? {});
    const difference = order.indexOf(actual.tier) - order.indexOf(expected.tier);
    if (difference !== 0) {
        mistakes.push({
            kind: difference > 0 ? "too_much" : "missing",
            text: `${id} at ${actual.tier} instead of ${expected.tier}`,
        });
    }

    const asks = CONFIRMATIONS.indexOf(actual.confirm ?? "none");
    if (asks < CONFIRMATIONS.indexOf(expected.confirm ?? "none")) {
        mistakes.push({ kind: "too_much", text: `${id} does not ask first` });
    }
    // Nobody is there to answer a program, so a call that asks fails
    if (kind === "watcher" && asks > 0) {
        mistakes.push({ kind: "missing", text: `${id} asks first, which a program cannot do` });
    }

    return mistakes;
}

function comparePart(expected: Part, actual: Part): Mistake[] {
    const mistakes: Mistake[] = [];

    for (const [id, grant] of Object.entries(expected.capabilities)) {
        const found = actual.capabilities[id];
        if (found) {
            mistakes.push(...compareGrant(id, grant, found, expected.kind));
        } else if (!actual.through?.includes(id)) {
            mistakes.push({ kind: "missing", text: id });
        }
    }
    for (const id of Object.keys(actual.capabilities)) {
        if (!expected.capabilities[id]) {
            mistakes.push({ kind: "too_much", text: id });
        }
    }

    const state = Object.fromEntries(Object.entries(actual.state).map(([name, access]) => [shortName(name), access]));
    for (const [document, access] of Object.entries(expected.state)) {
        if (!state[document]) {
            if (access === "read" && actual.through?.includes(document)) continue;
            mistakes.push({ kind: "missing", text: `${document} (${access})` });
        } else if (state[document] !== access) {
            mistakes.push({
                kind: access === "read" ? "too_much" : "missing",
                text: `${document} as ${state[document]} instead of ${access}`,
            });
        }
    }
    for (const document of Object.keys(state)) {
        if (!expected.state[document]) {
            mistakes.push({ kind: "too_much", text: `${document} (${state[document]})` });
        }
    }

    for (const id of expected.units ?? []) {
        if (!actual.units?.includes(id)) {
            mistakes.push({ kind: "missing", text: `the unit ${id}` });
        }
    }
    if (expected.required) {
        for (const id of Object.keys(expected.capabilities)) {
            if (expected.required.includes(id) && !actual.required?.includes(id)) {
                mistakes.push({ kind: "missing", text: `${id} is not required` });
            } else if (!expected.required.includes(id) && actual.required?.includes(id)) {
                mistakes.push({ kind: "too_much", text: `${id} cannot be declined` });
            }
        }
    }

    return mistakes.map((mistake) => ({ ...mistake, text: `${expected.name}: ${mistake.text}` }));
}

/** Names are the model's to choose, so each expected part is compared with the closest one. */
function pairParts(expected: Part[], actual: Part[]): [Part, Part][] {
    const candidates = expected.flatMap((e) =>
        actual.filter((a) => a.kind === e.kind).map((a) => ({ e, a, differences: comparePart(e, a).length })),
    );
    candidates.sort((x, y) => x.differences - y.differences);

    const pairs: [Part, Part][] = [];
    for (const { e, a } of candidates) {
        if (!pairs.some(([pe, pa]) => pe === e || pa === a)) {
            pairs.push([e, a]);
        }
    }
    return pairs;
}

/** What an update loses by not being an update of the same application. */
export function findLosses(current: AppDescription, updated: AppDescription): Mistake[] {
    const losses: Mistake[] = [];

    if (updated.id !== current.id) {
        losses.push({ kind: "missing", text: `the id is now ${updated.id}, which is another application without the saved data` });
    }
    for (const { name } of current.parts) {
        if (!updated.parts.some((part) => part.name === name)) {
            losses.push({ kind: "missing", text: `the component ${name} was moved or renamed` });
        }
    }
    for (const document of Object.keys(current.state)) {
        if (!updated.state[document]) {
            losses.push({ kind: "missing", text: `the document ${document} was moved or renamed, and its data left behind` });
        }
    }

    return losses;
}

/** What is wrong with the access a manifest asks for, whatever form it was written in. */
export function findMistakes(expected: AppDescription, actual: AppDescription): Mistake[] {
    const mistakes: Mistake[] = [];

    const pairs = pairParts(expected.parts, actual.parts);
    for (const [e, a] of pairs) {
        mistakes.push(...comparePart(e, a));
    }
    for (const part of expected.parts) {
        if (!pairs.some(([e]) => e === part)) {
            mistakes.push({ kind: "missing", text: `the ${part.kind} ${part.name}` });
        }
    }
    for (const part of actual.parts) {
        if (!pairs.some(([, a]) => a === part)) {
            mistakes.push({ kind: "too_much", text: `another ${part.kind}, ${part.name}` });
        }
    }
    for (const id of actual.unused ?? []) {
        mistakes.push({ kind: "too_much", text: `${id}, which nothing uses` });
    }

    for (const [name, schema] of Object.entries(expected.state)) {
        const found = Object.keys(actual.state).filter((document) => shortName(document) === name);
        if (found.length > 1) {
            mistakes.push({ kind: "missing", text: `${name} is saved ${found.length} times instead of shared` });
        }

        const written = JSON.stringify(found.map((document) => actual.state[document]));
        const fields = Object.keys((schema.properties as object | undefined) ?? {});
        for (const field of fields.filter((field) => found.length > 0 && !written.includes(`"${field}"`))) {
            mistakes.push({ kind: "missing", text: `${name}.${field}` });
        }
    }

    return mistakes;
}

/** Everything wrong with a manifest that follows the rules of its form. */
export function grade(task: ManifestTask, app: AppDescription): Mistake[] {
    const mistakes = findMistakes(task.expected, app);
    if (task.current) {
        mistakes.push(...findLosses(task.current.app, app));
    }
    if (task.oneScreen && (app.screens?.length ?? 1) > 1) {
        mistakes.push({ kind: "missing", text: `one screen for everything, instead of ${app.screens!.join(" and ")}` });
    }
    return mistakes;
}

/** Grants that mean nothing: capabilities and tiers that no source offers, and asking before a call that only reads. */
export function findUnknownGrants(app: AppDescription): string[] {
    const problems = app.parts.flatMap((part) =>
        Object.entries(part.capabilities).flatMap(([id, grant]) => {
            const offer = OFFERS.find((o) => o.id === id);
            if (!offer) return [`There is no capability "${id}".`];
            if (!offer.tiers[grant.tier]) {
                return [`"${id}" has no tier "${grant.tier}". Tiers: ${Object.keys(offer.tiers).join(", ")}.`];
            }
            if (offer.effect === "none" && (grant.confirm ?? "none") !== "none") {
                return [`"${id}" changes nothing, so it cannot have confirm. Leave it out.`];
            }
            return [];
        }),
    );
    return [...new Set(problems)];
}
