import { setTimeout as sleep } from "node:timers/promises";
import type { JsonSchema, Look } from "@wyco/core";
import { stylesOf } from "@wyco/core/look";
import {
    MAX_AUTO_TILE_HEIGHT,
    MIN_TILE_HEIGHT,
    NARROWEST_TILE_WIDTH,
    USUAL_TILE_WIDTHS,
    inControlId,
    startId,
    takeControlId,
} from "@wyco/core/shell";
import { viewDocument } from "@wyco/core/view";
import { withTurnedOff } from "../build/compiler.js";
import type { DescribedEnvironment } from "../gate/environments.js";
import { SchemaValidator } from "../gate/validator.js";
import { Browser, findBrowser, type Page } from "./browser.js";
import { CLOCK } from "./clock-script.js";
import { HOST, PROBE, type Clicked, type Measured } from "./render-scripts.js";
import { sampleFor } from "./sample.js";

export interface RenderReport {
    /**
     * `broken` means the view is unusable: it shows nothing, stops responding or leaves its page.
     * `problems` may only come from the made-up data, so they never stop an update.
     * `not_checked` is never a pass: nothing is known about the view.
     */
    status: "ok" | "problems" | "broken" | "not_checked";
    /** Why the view was not checked. */
    reason?: string;
    problems?: string[];
    /** Visible text, with made-up data. */
    text?: string;
    /** Shapes drawn as SVG, such as a chart's lines and bars. */
    drawn?: { lines: number; shapes: number };
    /** What the view called or subscribed to without any interaction. */
    called?: string[];
}

interface ViewCall {
    /** What the view uses. */
    id: string;
    input: unknown;
}

/** What came of a click on something in the view. */
export interface ClickReport {
    click: string;
    /** Why nothing was clicked. The clicks after this one were not made either. */
    problem?: string;
    /** What could be clicked instead. */
    names?: string[];
    /** Said if several things have the name, or if the click did nothing that can be told. */
    note?: string;
    /** What the view called or subscribed to since. */
    calls?: ViewCall[];
    /** Lines of text that are new, and those that are gone. */
    shows?: string[];
    no_longer_shows?: string[];
    errors?: string[];
}

/** What a view shows at one moment, and what changed since the one before. */
export interface MomentReport extends Omit<ClickReport, "click" | "problem" | "names" | "note"> {
    /** In seconds. */
    at: number;
}

/** One value of a stream that is watched over time. */
export interface TimedValue {
    /** In seconds, from when the view opens. */
    at: number;
    value?: unknown;
    /** Sends it again after each so many seconds, until the next value. */
    every?: number;
}

/** What a view shows, and what it does when it is used. */
export interface TrialReport extends RenderReport {
    /** What came of each click. `text`, `drawn` and `called` are from before them. */
    clicks?: ClickReport[];
    /** A PNG in base64, taken after the last click. */
    screenshot?: string;
    moments?: MomentReport[];
    /** One for each moment, like `screenshot`. */
    pictures?: string[];
}

export interface TrialInput extends RenderInput {
    /** What to click on, one after the other, by its label. */
    clicks?: readonly string[];
    screenshot?: boolean;
    /** When to look at the view, in seconds. The clicks come first. Time is made up too, so nobody waits for it. */
    watch?: readonly number[];
    /** When values arrive in a view that is watched, by the ID of a stream. */
    timeline?: Readonly<Record<string, readonly TimedValue[]>>;
}

export interface RenderInput {
    /** What the view may use. */
    environment: DescribedEnvironment;
    /** Compiled view, from `compileView`. */
    bundle: string;
    /** Name in the title bar. */
    title?: string;
    look?: Look;
    /** What the agent opens it with. Made up from the unit's own schema when missing. */
    input?: Record<string, unknown>;
    /** Values the agent wants to be returned, by the ID of what the view uses. */
    sampleData?: Record<string, unknown>;
    /** What to open it without, by ID, as if the user had turned that off. */
    without?: readonly string[];
}

const LAUNCH_TIMEOUT_MS = 10_000;
const RUN_TIMEOUT_MS = 12_000;
/** For opening the view once more to use it, without the clicks. */
const USE_TIMEOUT_MS = 4000;
/** For watching a view, however much time passes in it. */
const WATCH_TIMEOUT_MS = 25_000;
/** When the clicks come in a view that is watched, and how long after each other. In its own time. */
const FIRST_CLICK_MS = 200;
const CLICK_MS = 100;
/** Of one stream. */
const MAX_TIMED_VALUES = 5000;
/** How many copies of a view to open at the same time. */
const OPEN_AT_ONCE = 4;
const IDLE_MS = 60_000;
const SETTLE_MS = 600;
const RESIZE_MS = 150;
const MAX_TEXT = 1500;
/** For each click. */
const MAX_CALLS = 10;
const MAX_LINES = 30;

/** Tiles narrower than the one a view is opened in. */
const NARROWER_WIDTHS = [USUAL_TILE_WIDTHS.from, NARROWEST_TILE_WIDTH];

/** The simplest view there is. It normally shows up in well under a second. */
const PLAIN_VIEW = `document.getElementById("root").textContent = "ready";`;
const PLAIN_VIEW_TIMEOUT_MS = 3000;

const TOO_SLOW: RenderReport = {
    status: "not_checked",
    reason: "This computer is too busy to tell whether the view works. Submit it again later to check it.",
};

/** What a view can read. */
interface Source {
    stream: boolean;
    schema: JsonSchema;
}

/** The calls are all that were made so far. */
type Snapshot = Measured & { calls: ViewCall[] };

interface Observations {
    light: Snapshot;
    dark: Snapshot;
    /** The same as `light`, and then in narrower tiles. Widths are in pixels. */
    sizes: Array<{ width: number; seen: Snapshot }>;
    /** The view opened without its input, then given it. Only for views that declare one. */
    lateProps: { before: Snapshot; after: Snapshot } | null;
}

class TimeoutError extends Error {}

/** The view tried to open another page. */
class LeftError extends Error {}

function messageOf(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
    let timer: NodeJS.Timeout;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new TimeoutError("timed out")), ms);
    });
    return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/**
 * The agent's own samples for a source, or values made up from its schema. A stream takes a list of values.
 * Many agents give it a single one, which can only mean that it sends just that.
 */
function valuesFor(source: Source, supplied: unknown): unknown[] {
    if (supplied !== undefined) {
        return source.stream && Array.isArray(supplied) ? supplied : [supplied];
    }
    const count = source.stream ? 4 : 1;
    return Array.from({ length: count }, (_, n) => sampleFor(source.schema, n));
}

/** By the ID of a stream, what it sends and when, in milliseconds. */
type Schedule = Record<string, Array<{ at: number; value: unknown }>>;

/** Each value as often as it is sent until `end`, which is in seconds. */
function scheduleOf(timeline: NonNullable<TrialInput["timeline"]>, end: number): Schedule {
    const spread = (values: readonly TimedValue[]) =>
        values.flatMap(({ at, value, every }, i) => {
            const until = Math.min(values[i + 1]?.at ?? Infinity, end);
            const more = every ? Math.max(0, Math.ceil((until - at) / every) - 1) : 0;
            return Array.from({ length: 1 + more }, (_, n) => ({
                at: Math.round((at + n * (every ?? 0)) * 1000),
                value,
            }));
        });
    return Object.fromEntries(Object.entries(timeline).map(([id, values]) => [id, spread(values)]));
}

interface ViewSetup {
    title?: string;
    look?: Look;
    bundle: string;
    props: Record<string, unknown>;
    /** Made-up values, by the ID of what the view uses. */
    data: Record<string, { stream: boolean; values: unknown[] }>;
    /** Gives the view a clock that only goes on when told to. */
    timeline?: Schedule;
}

/** The document the shell uses, with the probe added, and a clock before it if the view is watched. */
function checkedDocument(look: Look | undefined, hasClock: boolean): string {
    const scripts = hasClock ? [CLOCK, PROBE] : [PROBE];
    const added = scripts.map((script) => `<script>${script}</script>`).join("");
    return viewDocument(look).replace("<body>", () => `<body>${added}`);
}

/** Paints the title bar as the shell does. Without colors of the view, these are those of the shell. */
function barStyleFor(look: Look = {}): string {
    const { scheme, variables } = stylesOf(look) ?? {
        scheme: "light dark",
        variables: { bg: "light-dark(#fff,#1e1e1f)", ink: "light-dark(#161616,#efefee)", line: "light-dark(#d5d5d3,#353538)" },
    };
    return `color-scheme:${scheme};background:${variables.bg};color:${variables.ink};border-bottom:1px solid ${variables.line}`;
}

/** In the page, in pixels. */
type Place = Record<"x" | "y" | "width" | "height", number>;

/** One open copy of the view, answered with made-up data. */
class OpenView {
    private constructor(private readonly page: Page) {}

    static async open(browser: Browser, { look, title = "", ...setup }: ViewSetup): Promise<OpenView> {
        const page = await browser.open();
        const isWatched = setup.timeline !== undefined;
        await page.setTheme("light", isWatched ? "moving" : "still");

        await page.evaluate(
            `${HOST}(${JSON.stringify({
                doc: checkedDocument(look, isWatched),
                width: USUAL_TILE_WIDTHS.to,
                title,
                barStyle: barStyleFor(look),
                ...setup,
            })})`,
        );

        const view = new OpenView(page);
        if (!isWatched) {
            await view.waitUntilSettled();
        }
        return view;
    }

    measure(): Promise<Snapshot> {
        return this.ask("measure()");
    }

    async click(name: string): Promise<Clicked> {
        const clicked = await this.ask<Clicked>(`click(${JSON.stringify(name)})`);
        await sleep(SETTLE_MS);
        return clicked;
    }

    /** The same without waiting, for a view with a clock. */
    clickNow(name: string): Promise<Clicked> {
        return this.ask(`click(${JSON.stringify(name)})`);
    }

    /** Lets time pass in a view with a clock, until so many milliseconds after it opened. */
    async advanceTo(at: number): Promise<void> {
        await this.ask(`advance(${at})`);
    }

    /** The whole tile with its title bar, as high as the shell would make it. */
    async takePicture(height: number): Promise<string> {
        const { x, y, width, height: barHeight } = await this.page.evaluate<Place>(
            "wycoCheck.placeOfBar()",
        );
        const shown = Math.min(Math.max(height, MIN_TILE_HEIGHT), MAX_AUTO_TILE_HEIGHT);
        return this.page.takePicture({ x, y, width, height: barHeight + shown });
    }

    async measureInDark(): Promise<Snapshot> {
        await this.page.setTheme("dark");
        await sleep(100);
        return this.measure();
    }

    async measureAt(width: number): Promise<Snapshot> {
        await this.page.evaluate(`wycoCheck.setWidth(${width})`);
        await sleep(RESIZE_MS);
        return this.measure();
    }

    async setProps(props: Record<string, unknown>): Promise<void> {
        await this.page.evaluate(`wycoCheck.setProps(${JSON.stringify(props)})`);
        await sleep(SETTLE_MS);
    }

    close(): Promise<void> {
        return this.page.close();
    }

    /** Waits for something to appear, then for data and layout to settle. */
    private async waitUntilSettled(): Promise<void> {
        for (let attempt = 0; attempt < 20; attempt++) {
            const seen = await this.measure();
            if (!isBlank(seen) || seen.errors.length > 0) {
                break;
            }
            await sleep(100);
        }
        await sleep(SETTLE_MS);
    }

    private async ask<T extends object>(expression: string): Promise<T> {
        const result = await this.page.evaluate<T | { left: true }>(`wycoCheck.${expression}`);
        if ("left" in result) {
            throw new LeftError();
        }
        return result;
    }
}

const calledIn = ({ calls }: Snapshot) => [...new Set(calls.map(({ id }) => id))];

/** The lines of one text that the other doesn't have, or not as often. */
function linesOnlyIn(text: string, other: string): string[] {
    const rest = other.split("\n");
    return text.split("\n").filter((line) => {
        const at = rest.indexOf(line);
        if (at >= 0) {
            rest.splice(at, 1);
        }
        return at < 0 && line !== "";
    });
}

/** Leaves out what has nothing to say. */
function whatChanged(before: Snapshot, after: Snapshot): Omit<ClickReport, "click"> {
    const calls = after.calls.slice(before.calls.length);
    const changes = {
        calls: [...new Map(calls.map((call) => [JSON.stringify(call), call])).values()].slice(0, MAX_CALLS),
        shows: linesOnlyIn(after.text, before.text).slice(0, MAX_LINES),
        no_longer_shows: linesOnlyIn(before.text, after.text).slice(0, MAX_LINES),
        errors: after.errors.filter((error) => !before.errors.includes(error)),
    };
    return Object.fromEntries(Object.entries(changes).filter(([, found]) => found.length > 0));
}

function isBlank({ text, other, shapes, lines }: Measured): boolean {
    return !text && !other && !shapes && !lines;
}

const NOTHING_YET: Snapshot = {
    text: "",
    lines: 0,
    shapes: 0,
    emptyCharts: 0,
    other: 0,
    faint: [],
    errors: [],
    height: 0,
    wide: false,
    missingCharts: 0,
    stacked: [],
    overlaps: [],
    calls: [],
};

const errorsOf = ({ errors }: Measured) => errors.map((error) => `Error: ${error}`);

/** Tells a view that does not work from a computer too busy to show any view in time. */
function showsPlainView(starting: Promise<Browser>): Promise<boolean> {
    const open = async () => {
        const view = await OpenView.open(await starting, { bundle: PLAIN_VIEW, props: {}, data: {} });
        const shown = !isBlank(await view.measure());
        await view.close();
        return shown;
    };
    return withTimeout(open(), PLAIN_VIEW_TIMEOUT_MS).catch(() => false);
}

function findProblems({ light, dark, sizes, lateProps }: Observations): string[] {
    const problems = errorsOf(light);

    if (isBlank(light) && light.errors.length === 0) {
        problems.push("Nothing is visible.");
    }
    if (light.emptyCharts > 0) {
        problems.push(
            `${light.emptyCharts} chart(s) show no data. Check dataKey and the data passed in.`,
        );
    }
    if (light.missingCharts > 0) {
        problems.push(
            "A ResponsiveContainer has no size, so its chart is missing. Give it a height in pixels.",
        );
    }

    const tooWide = sizes.filter(({ seen }) => seen.wide);
    if (tooWide.length > 0) {
        problems.push(`The view scrolls sideways ${inTiles(tooWide)}.`);
    }
    problems.push(...findStackedColumns(light), ...findOverlappingText(sizes));

    problems.push(...findFaintText("light", light), ...findFaintText("dark", dark));

    if (lateProps) {
        problems.push(...findLatePropsProblems(light, lateProps.before, lateProps.after));
    }
    return problems;
}

function inTiles(sizes: Observations["sizes"]): string {
    return `in a tile ${sizes.map(({ width }) => width).join("px or ")}px wide`;
}

function findOverlappingText(sizes: Observations["sizes"]): string[] {
    const affected = sizes.filter(({ seen }) => seen.overlaps.length > 0);
    if (affected.length === 0) {
        return [];
    }

    const pairs = affected.flatMap(({ seen }) => seen.overlaps);
    const examples = new Set(pairs.map(([one, other]) => `"${one}" and "${other}"`));
    return [
        `Text is drawn over other text ${inTiles(affected)}: ${[...examples].slice(0, 3).join(", ")}. ` +
            "Give each its own place, with room for the longest value.",
    ];
}

/** Such columns show up once the tile is maximized, so nothing else tells the agent. */
function findStackedColumns({ stacked }: Measured): string[] {
    if (stacked.length === 0) {
        return [];
    }

    const names = new Set(stacked.map(({ name, waitsFor }) => `"${name}" (${waitsFor}px)`));
    return [
        `Stacked in one column although there is room for more: ${[...names].slice(0, 3).join(", ")}. ` +
            `These wait for the width in brackets, and a tile is usually ${USUAL_TILE_WIDTHS.from} to ${USUAL_TILE_WIDTHS.to}px wide. ` +
            "Use the class grid without a fixed number of columns.",
    ];
}

function findFaintText(scheme: "light" | "dark", { faint }: Measured): string[] {
    if (faint.length === 0) {
        return [];
    }

    const examples = [...new Set(faint)].slice(0, 3).map((text) => `"${text}"`);
    return [
        `Hard to read in ${scheme} mode: ${examples.join(", ")}. Use the shared colour variables.`,
    ];
}

/** Compares a view opened with its input to one that received it after opening. */
function findLatePropsProblems(normal: Measured, before: Measured, after: Measured): string[] {
    const crash = after.errors.find((error) => !normal.errors.includes(error));
    if (crash) {
        return [`Error when the view opens before its input arrives: ${crash}`];
    }

    const unchanged = after.text === before.text;
    if (unchanged && after.text !== normal.text) {
        return [
            "Input that arrives after the view opens is ignored. Read it from the props, not from useState.",
        ];
    }
    return [];
}

/**
 * Opens a compiled view in a headless browser and reports what a person would see. Every value
 * is made up from schemas or supplied by the agent, so the report holds nothing private.
 */
export class RenderChecker {
    private browser: Promise<Browser> | null = null;
    private idle: NodeJS.Timeout | undefined;
    private queue: Promise<unknown> = Promise.resolve();
    private readonly validator = new SchemaValidator();

    constructor(private readonly findExecutable: () => string | null = findBrowser) {}

    /** What is wrong with the values that an agent sent for a view, so that they aren't blamed on the view. */
    problemsWith(
        environment: DescribedEnvironment,
        { input, sampleData = {}, watch, timeline = {} }: Pick<TrialInput, "input" | "sampleData" | "watch" | "timeline">,
    ): string[] {
        const wrongInput =
            input && environment.input ? this.validator.validate(environment.input, input).errors : [];
        const sources = this.sourcesOf(environment);
        const wrongSamples = Object.entries(sampleData).flatMap(([id, sample]) => {
            const source = sources.get(id);
            if (!source) {
                return [`sample_data: this view has no access to "${id}"`];
            }
            return valuesFor(source, sample).flatMap((value) => {
                const { errors } = this.validator.validate(source.schema, value);
                return errors.map((error) => `sample_data: "${id}" ${error}`);
            });
        });
        const wrongTimes = Object.entries(timeline).flatMap(([id, values]) => {
            const source = sources.get(id);
            if (!source?.stream) {
                return [`timeline: ${source ? `"${id}" isn't a stream` : `this view has no access to "${id}"`}`];
            }
            const errors = values.flatMap(({ value }) => this.validator.validate(source.schema, value).errors);
            if (values.some(({ at }, i) => i > 0 && at <= values[i - 1]!.at)) {
                errors.push("needs a later `at` for each value than for the one before");
            }
            return [...new Set(errors)].map((error) => `timeline: "${id}" ${error}`);
        });
        if (Object.keys(timeline).length > 0 && !watch?.length) {
            wrongTimes.push("timeline: say in `watch` at which seconds to look at the view");
        } else if (wrongTimes.length === 0) {
            const schedule = scheduleOf(timeline, Math.max(0, ...(watch ?? [])));
            const tooLong = Object.keys(schedule).filter((id) => schedule[id]!.length > MAX_TIMED_VALUES);
            wrongTimes.push(...tooLong.map((id) => `timeline: "${id}" sends more than ${MAX_TIMED_VALUES} values`));
        }
        return [...wrongInput.map((error) => `input: ${error}`), ...wrongSamples, ...wrongTimes];
    }

    check(input: RenderInput): Promise<RenderReport> {
        return this.next((browser) => this.inspect(browser, input), RUN_TIMEOUT_MS);
    }

    /** The same, and then uses the view as a person would: clicks through it, and says what each click did. */
    tryOut(input: TrialInput): Promise<TrialReport> {
        const { clicks = [], screenshot, watch = [] } = input;
        const isWatched = watch.length > 0;
        const isUsed = clicks.length > 0 || (screenshot && !isWatched);
        if (!isUsed && !isWatched) {
            return this.check(input);
        }

        const work = async (browser: Browser): Promise<TrialReport> => {
            let report: TrialReport = await this.inspect(browser, input);
            const canBeUsed = () => report.status === "ok" || report.status === "problems";
            if (isUsed && canBeUsed()) {
                report = await this.use(browser, { ...input, screenshot: screenshot && !isWatched }, report);
            }
            return isWatched && canBeUsed() ? this.watch(browser, input, report) : report;
        };
        const watching = isWatched ? WATCH_TIMEOUT_MS + 1000 : 0;
        return this.next(work, RUN_TIMEOUT_MS + USE_TIMEOUT_MS + clicks.length * SETTLE_MS + watching);
    }

    /**
     * Opens a view that works without each part that the user can turn off, and then without all of them.
     * Returns why it is of no use like that. `complete` is what the check of the whole view found.
     */
    async problemsWithoutOptional(input: RenderInput, complete: RenderReport): Promise<string[]> {
        const optional = input.environment.capabilities.filter((use) => use.optional).map(({ id }) => id);
        if (optional.length === 0 || complete.status === "broken" || complete.status === "not_checked") {
            return [];
        }

        const work = async (browser: Browser): Promise<string[]> => {
            const problems: string[] = [];
            for (let at = 0; at < optional.length; at += OPEN_AT_ONCE) {
                const some = optional.slice(at, at + OPEN_AT_ONCE);
                const found = some.map(async (id) => {
                    const missing = await this.openWithout(browser, input, [id], complete);
                    return missing.map((problem) => `Without "${id}", which is optional: ${problem}`);
                });
                problems.push(...(await Promise.all(found)).flat());
            }
            if (problems.length > 0 || optional.length === 1) {
                return problems;
            }
            const missing = await this.openWithout(browser, input, optional, complete);
            return missing.map((problem) => `Without all that is optional: ${problem}`);
        };
        const rounds = Math.ceil(optional.length / OPEN_AT_ONCE) + 1;
        const found = await this.next(work, RUN_TIMEOUT_MS + rounds * USE_TIMEOUT_MS);
        if (Array.isArray(found)) {
            return found;
        }
        return found.status === "broken"
            ? (found.problems ?? []).map((problem) => `Without something that is optional: ${problem}`)
            : [];
    }

    async close(): Promise<void> {
        clearTimeout(this.idle);
        const browser = await this.browser?.catch(() => null);
        this.browser = null;
        await browser?.kill();
    }

    private sourcesOf(
        { capabilities, devices }: DescribedEnvironment,
        without: readonly string[] = [],
    ): Map<string, Source> {
        // Nothing else is there, so the view is in control of all that it can change
        const inControlOf = (device: string): Source => {
            const canChange = capabilities.some(
                ({ id, source, shape }) => source === device && shape === "action" && !without.includes(id),
            );
            return { stream: true, schema: { const: canChange } };
        };
        return new Map<string, Source>([
            ...capabilities.flatMap(({ id, shape, start, output_schema: schema }): Array<[string, Source]> => {
                const source = { stream: shape === "stream", schema };
                return start === undefined
                    ? [[id, source]]
                    : [
                          // Null while it doesn't run
                          [id, { ...source, schema: { anyOf: [schema, { type: "null" }] } }],
                          ...(start ? [[startId(id), source] as [string, Source]] : []),
                      ];
            }),
            ...devices.flatMap(({ source }): Array<[string, Source]> => [
                [inControlId(source), inControlOf(source)],
                [takeControlId(source), inControlOf(source)],
            ]),
        ]);
    }

    /** One at a time, so a slow view cannot make another look slow. */
    private next<T>(work: (browser: Browser) => Promise<T>, timeoutMs: number): Promise<T | RenderReport> {
        const run = this.queue.then(() => this.run(work, timeoutMs));
        this.queue = run.catch(() => {});
        return run;
    }

    private async run<T>(work: (browser: Browser) => Promise<T>, timeoutMs: number): Promise<T | RenderReport> {
        const executable = this.findExecutable();
        if (!executable) {
            return { status: "not_checked", reason: "No Chrome or Chromium is installed" };
        }

        clearTimeout(this.idle);

        let browser: Browser;
        try {
            browser = await this.getBrowser(executable);
        } catch (err) {
            this.browser = null;
            return {
                status: "not_checked",
                reason: `The browser did not start: ${messageOf(err)}`,
            };
        }

        try {
            return await withTimeout(work(browser), timeoutMs);
        } catch (err) {
            void browser.kill();
            this.browser = null;

            if (err instanceof TimeoutError && !(await showsPlainView(this.getBrowser(executable)))) {
                await this.close();
                return TOO_SLOW;
            }
            return this.reportFailure(err);
        } finally {
            this.idle = setTimeout(() => void this.close(), IDLE_MS);
            this.idle.unref();
        }
    }

    private reportFailure(err: unknown): RenderReport {
        if (err instanceof TimeoutError) {
            return {
                status: "broken",
                problems: ["The view stopped responding, perhaps in an endless loop."],
            };
        }
        if (err instanceof LeftError) {
            return {
                status: "broken",
                problems: [
                    "The view tried to open another page. The sandbox blocks that, and the view goes blank.",
                ],
            };
        }
        return { status: "not_checked", reason: messageOf(err) };
    }

    /** The browser from the last check, or a new one if that has crashed or been closed. */
    private async getBrowser(executable: string): Promise<Browser> {
        const last = await this.browser;
        if (last?.closed) {
            this.browser = null;
        }

        this.browser ??= withTimeout(this.launch(executable), LAUNCH_TIMEOUT_MS);
        return this.browser;
    }

    private async launch(executable: string): Promise<Browser> {
        const browser = new Browser(executable);
        try {
            await withTimeout(browser.send("Browser.getVersion"), LAUNCH_TIMEOUT_MS - 500);
            return browser;
        } catch (err) {
            void browser.kill();
            throw err;
        }
    }

    private async inspect(browser: Browser, input: RenderInput): Promise<RenderReport> {
        const observations = await this.observe(browser, input);
        const problems = findProblems(observations);
        const { text, lines, shapes } = observations.light;

        const report: RenderReport = {
            status: "ok",
            text: text.slice(0, MAX_TEXT),
            drawn: { lines, shapes },
            called: calledIn(observations.light),
        };
        if (problems.length > 0) {
            report.status = "problems";
            report.problems = problems;
        }

        // React removes everything when a view throws, so a crash leaves nothing visible either
        if (isBlank(observations.light)) {
            const unexplained = observations.light.errors.length === 0;
            if (unexplained && !(await showsPlainView(Promise.resolve(browser)))) {
                return TOO_SLOW;
            }
            report.status = "broken";
        }
        return report;
    }

    /** Adds to the report on a view what happens when it is used. */
    private async use(browser: Browser, input: TrialInput, opened: RenderReport): Promise<TrialReport> {
        const view = await OpenView.open(browser, this.setupFor(input));

        let seen = await view.measure();
        const clicks: ClickReport[] = [];
        for (const name of input.clicks ?? []) {
            const clicked = await view.click(name);
            if ("problem" in clicked) {
                const { problem, names } = clicked;
                clicks.push({ click: name, problem, ...(names ? { names } : {}) });
                break;
            }

            const before = seen;
            seen = await view.measure();
            const changes = whatChanged(before, seen);
            const notes = [
                ...(clicked.count > 1 ? [`${clicked.count} things have this name, and the first was clicked.`] : []),
                ...(Object.keys(changes).length === 0 ? ["No text changed, and nothing was called."] : []),
            ];
            clicks.push({ click: name, ...(notes.length > 0 ? { note: notes.join(" ") } : {}), ...changes });
        }

        const report: TrialReport = {
            ...opened,
            ...(clicks.length > 0 ? { clicks } : {}),
            ...(input.screenshot ? { screenshot: await view.takePicture(seen.height) } : {}),
        };
        await view.close();

        const isGone = isBlank(seen);
        const problems = new Set([
            ...(opened.problems ?? []),
            ...errorsOf(seen),
            ...(isGone ? ["Nothing is visible any more after the clicks."] : []),
        ]);
        if (problems.size === 0) {
            return report;
        }
        return { ...report, status: isGone ? "broken" : "problems", problems: [...problems] };
    }

    /** Adds to the report on a view what it shows as time passes. */
    private async watch(browser: Browser, input: TrialInput, opened: TrialReport): Promise<TrialReport> {
        const times = [...new Set(input.watch)].sort((one, other) => one - other);
        const timeline = scheduleOf(input.timeline ?? {}, times.at(-1)!);
        const view = await OpenView.open(browser, { ...this.setupFor(input), timeline });

        const moments: MomentReport[] = [];
        const pictures: string[] = [];
        let seen = NOTHING_YET;
        const look = async () => {
            let at = FIRST_CLICK_MS;
            for (const name of input.clicks ?? []) {
                await view.advanceTo(at);
                if ("problem" in (await view.clickNow(name))) {
                    break;
                }
                at += CLICK_MS;
            }
            for (const second of times) {
                await view.advanceTo(second * 1000);
                const before = seen;
                seen = await view.measure();
                moments.push({ at: second, ...whatChanged(before, seen) });
                if (input.screenshot) {
                    pictures.push(await view.takePicture(seen.height));
                }
            }
        };

        const problems = new Set(opened.problems);
        try {
            await withTimeout(look(), WATCH_TIMEOUT_MS);
        } catch (err) {
            if (!(err instanceof TimeoutError)) {
                throw err;
            }
            problems.add("The view was too slow to watch for that long. Look at it earlier, or send fewer values.");
        }
        await view.close();

        const isGone = moments.length > 0 && isBlank(seen);
        for (const error of errorsOf(seen)) {
            problems.add(error);
        }
        if (isGone) {
            problems.add(`Nothing is visible any more after ${moments.at(-1)!.at} seconds.`);
        }
        return {
            ...opened,
            ...(problems.size > 0 ? { status: isGone ? "broken" : "problems", problems: [...problems] } : {}),
            moments,
            ...(input.screenshot ? { pictures } : {}),
        };
    }

    /** Why a view is of no use without some parts. What the whole view has too doesn't count. */
    private async openWithout(
        browser: Browser,
        input: RenderInput,
        without: readonly string[],
        complete: RenderReport,
    ): Promise<string[]> {
        const view = await OpenView.open(browser, this.setupFor({ ...input, without }));
        const seen = await view.measure();
        await view.close();
        const errors = errorsOf(seen).filter((error) => !complete.problems?.includes(error));
        return errors.length === 0 && isBlank(seen) ? ["Nothing is visible."] : errors;
    }

    /** What the view is opened with, and what it is answered. */
    private setupFor(input: RenderInput): ViewSetup {
        const data: ViewSetup["data"] = {};
        for (const [id, source] of this.sourcesOf(input.environment, input.without)) {
            data[id] = {
                stream: source.stream,
                values: valuesFor(source, input.sampleData?.[id]),
            };
        }

        const inputSchema = input.environment.input;
        let props = input.input ?? {};
        if (!input.input && inputSchema) {
            props = sampleFor(inputSchema) as Record<string, unknown>;
        }
        const { title, look } = input;
        return { bundle: withTurnedOff(input.bundle, input.without ?? []), props, data, title, look };
    }

    private async observe(browser: Browser, input: RenderInput): Promise<Observations> {
        const setup = this.setupFor(input);
        const { props } = setup;

        const openWith = (firstProps: Record<string, unknown>) =>
            OpenView.open(browser, { ...setup, props: firstProps });

        const observeNormally = async () => {
            const view = await openWith(props);
            const light = await view.measure();
            const dark = await view.measureInDark();

            const sizes: Observations["sizes"] = [{ width: USUAL_TILE_WIDTHS.to, seen: light }];
            for (const width of NARROWER_WIDTHS) {
                sizes.push({ width, seen: await view.measureAt(width) });
            }
            await view.close();
            return { light, dark, sizes };
        };

        // An agent's input can be approved, or replaced, after the view is already open
        const observeLateProps = async () => {
            const view = await openWith({});
            const before = await view.measure();
            await view.setProps(props);
            const after = await view.measure();
            await view.close();
            return { before, after };
        };

        const [normal, lateProps] = await Promise.all([
            observeNormally(),
            input.environment.input ? observeLateProps() : null,
        ]);
        return { ...normal, lateProps };
    }
}
