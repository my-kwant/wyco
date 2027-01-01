import type { CapabilityDescriptor } from "./capability.js";
import type { AskReason } from "./consent.js";
import type { ConfirmationMode, UnitManifest } from "./manifest.js";
import type { Signal } from "./signal.js";

/**
 * How the shell shows views. The shell lays out its tiles with these numbers, agents are told
 * about them, and the render check opens views at the widths that follow from them.
 */

/** The workspace is a grid, and each open view is a tile in it. Widths are in columns. */
export const WORKSPACE_COLUMNS = 12;
export const DEFAULT_TILE_SPAN = 6;
export const MIN_TILE_SPAN = 3;

/** In pixels. A tile follows its content between the first two, and the user can go up to the last. */
export const MIN_TILE_HEIGHT = 120;
export const MAX_AUTO_TILE_HEIGHT = 900;
export const MAX_TILE_HEIGHT = 1600;

/** What takes up width around the tiles, in pixels. The shell's stylesheet has the same numbers. */
export const SHELL_FRAME = { appList: 232, inbox: 364, padding: 12, tileGap: 12 } as const;

/** Some systems draw it over the page instead, which leaves a little more room. */
const SCROLLBAR = 15;

/** A tile that nobody has resized, in a window with the inbox open, as it is at first. */
function defaultTileWidth(windowWidth: number): number {
    const { appList, inbox, padding, tileGap } = SHELL_FRAME;
    const workspace = windowWidth - appList - inbox - 2 * padding - SCROLLBAR;
    const column = (workspace - (WORKSPACE_COLUMNS - 1) * tileGap) / WORKSPACE_COLUMNS;
    return Math.floor(DEFAULT_TILE_SPAN * column + (DEFAULT_TILE_SPAN - 1) * tileGap);
}

/** Default tiles on a laptop and on a full HD screen, in pixels. */
export const USUAL_TILE_WIDTHS = {
    from: defaultTileWidth(1440),
    to: defaultTileWidth(1920),
} as const;

/** A phone, or a tile the user made small. The shell allows less, but no view has to fit that. */
export const NARROWEST_TILE_WIDTH = 280;

/** Words that aren't written in small letters. */
const SPELLINGS = new Map(
    [
        ...["AI", "API", "CPU", "DNS", "GPU", "HDD", "ID", "IP", "LED", "NAS", "OS", "PC", "RAM", "SSD", "TV", "UPS", "URL", "USB", "VM"],
        ...["KB", "MB", "GB", "TB", "KiB", "MiB", "GiB", "TiB", "Mbps", "Gbps", "MHz", "GHz", "kWh", "EUR", "USD"],
    ].map((word) => [word.toLowerCase(), word]),
);

/** Splits a name from code into words, and spells them as people do: "usedGiB" is "used GiB". Drops nothing but the separators. */
export function readableName(name: string): string {
    return name
        .replace(/([a-z\d])([A-Z])/g, "$1 $2")
        .replace(/[-_\s]+/g, " ")
        .trim()
        // Units with a capital letter inside
        .replace(/\b([KMGT]i|k) (B|Wh)\b/g, "$1$2")
        .split(" ")
        .map((word) => SPELLINGS.get(word.toLowerCase()) ?? word.toLowerCase())
        .join(" ");
}

/** What people read instead of the ID: "hot-shares" is "Hot shares". */
export function unitTitle(id: string): string {
    const text = readableName(id);
    return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * Whether each call to a unit starts a run that belongs to the caller, because it takes an input or gives
 * one answer. Any other unit in the background has one run for all who use it.
 */
export function runsPerCall({ runs, input, output }: UnitManifest): boolean {
    return runs === "background" && (input !== undefined || output?.shape === "request");
}

/**
 * What `inControl()` calls in the code of a unit: whether it is in control of what a source changes. Like the
 * two below, wyco answers this itself. They are no capabilities, so no unit lists them.
 */
export function inControlId(source: string): string {
    return `${source}.in_control`;
}

/** What `takeControl()` calls: the same, but it also asks for control. Older apps know it as `control()`. */
export function takeControlId(source: string): string {
    return `${source}.control`;
}

export function takesControl(id: string): boolean {
    return id.endsWith(".control");
}

const START = "start:";
const STOP = "stop:";

/** What `start()` of a program calls in the code of a unit that may start it. */
export function startId(unitId: string): string {
    return START + unitId;
}

/** What an agent does when it stops a program. Units stop one by leaving it. */
export function stopId(unitId: string): string {
    return STOP + unitId;
}

/** The program that an agent stops with this. Undefined for anything else. */
export function stoppedBy(id: string): string | undefined {
    return id.startsWith(STOP) ? id.slice(STOP.length) : undefined;
}

/** The program that a call starts. Undefined if it is a call to anything else. */
export function startedBy(id: string): string | undefined {
    return id.startsWith(START) ? id.slice(START.length) : undefined;
}

/** Whether wyco answers a call itself. All of these go on, and none is an action by itself. */
export function isAnsweredByWyco(id: string): boolean {
    return id.endsWith(".in_control") || takesControl(id) || startedBy(id) !== undefined;
}

/** What the user has to do before a call that is asked about for these reasons. */
export function confirmationMode(
    reasons: readonly AskReason[],
    wanted: ConfirmationMode = "none",
): ConfirmationMode {
    if (reasons.includes("always")) {
        return "typed_confirm";
    }
    if (reasons.includes("confirm")) {
        // Or a unit that it gives an input to wants it
        return wanted === "none" ? "per_invocation" : wanted;
    }
    return reasons.length > 0 ? "per_invocation" : "none";
}

/** How long after the user pressed something in a view its calls count as what they asked for. */
export const PRESS_COUNTS_MS = 5000;

/** What the shell says about the press that a call follows. */
export interface ReportedPress {
    /** Counts up in each view, and so tells one press from the next. */
    number: number;
    ms_ago: number;
}

/** What wyco sends the shell about a stream that a view follows, all of them over one connection. */
export type StreamEvent = { stream_id: string } & (
    | { signal: Signal<unknown> }
    /** The last one. */
    | { end: { status: "ok" } | { status: "error"; code: string; message: string } }
);
