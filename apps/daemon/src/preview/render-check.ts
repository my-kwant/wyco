import { setTimeout as sleep } from "node:timers/promises";
import { grantsOf, type ApplicationManifest, type CapabilityDescriptor, type JsonSchema } from "@wyco/core";
import { NARROWEST_TILE_WIDTH, USUAL_TILE_WIDTHS } from "@wyco/core/shell";
import { VIEW_SRCDOC } from "@wyco/core/view";
import { projectJsonSchema } from "../gate/projector.js";
import { SchemaValidator } from "../gate/validator.js";
import { Browser, findBrowser, type Page } from "./browser.js";
import { HOST, PROBE, type Measured } from "./render-scripts.js";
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

export interface RenderInput {
    manifest: ApplicationManifest;
    registry: ReadonlyMap<string, CapabilityDescriptor>;
    /** Compiled view, from `bundleViewComponent`. */
    bundle: string;
    /** Props the agent supplied. Made up from `props_schema` when missing. */
    props?: Record<string, unknown>;
    /** Values the agent wants sources to return, by capability id or stream name. */
    sampleData?: Record<string, unknown>;
}

const LAUNCH_TIMEOUT_MS = 10_000;
const RUN_TIMEOUT_MS = 12_000;
const IDLE_MS = 60_000;
const SETTLE_MS = 600;
const RESIZE_MS = 150;
const MAX_TEXT = 1500;

/** Tiles narrower than the one a view is opened in. */
const NARROWER_WIDTHS = [USUAL_TILE_WIDTHS.from, NARROWEST_TILE_WIDTH];

/** The simplest view there is. It normally shows up in well under a second. */
const PLAIN_VIEW = `document.getElementById("root").textContent = "ready";`;
const PLAIN_VIEW_TIMEOUT_MS = 3000;

const TOO_SLOW: RenderReport = {
    status: "not_checked",
    reason: "This computer is too busy to tell whether the view works. Submit it again later to check it.",
};

/** What a view can read: a capability, or a stream from the app's own program. */
interface Source {
    stream: boolean;
    schema: JsonSchema;
}

type Snapshot = Measured & { called: string[] };

interface Observations {
    light: Snapshot;
    dark: Snapshot;
    /** The same as `light`, and then in narrower tiles. Widths are in pixels. */
    sizes: Array<{ width: number; seen: Snapshot }>;
    /** The view opened without props, then given them. Only for views that declare props. */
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

/** The agent's own samples for a source, or values made up from its schema. */
function valuesFor(source: Source, supplied: unknown): unknown[] {
    if (supplied !== undefined) {
        return source.stream ? (supplied as unknown[]) : [supplied];
    }

    const count = source.stream ? 4 : 1;
    return Array.from({ length: count }, (_, n) => sampleFor(source.schema, n));
}

interface ViewSetup {
    bundle: string;
    props: Record<string, unknown>;
    /** Made-up values, by capability id or stream name. */
    data: Record<string, { stream: boolean; values: unknown[] }>;
}

/** The document the shell uses, with the probe added. */
const CHECKED_DOC = VIEW_SRCDOC.replace("<body>", () => `<body><script>${PROBE}</script>`);

/** One open copy of the view, answered with made-up data. */
class OpenView {
    private constructor(private readonly page: Page) {}

    static async open(browser: Browser, setup: ViewSetup): Promise<OpenView> {
        const page = await browser.open();
        await page.setTheme("light");

        await page.evaluate(`new Promise((resolve) => {
            if (document.readyState === "complete") {
                resolve();
            } else {
                addEventListener("load", () => resolve());
            }
        })`);
        await page.evaluate(
            `${HOST}(${JSON.stringify({ doc: CHECKED_DOC, width: USUAL_TILE_WIDTHS.to, ...setup })})`,
        );

        const view = new OpenView(page);
        await view.waitUntilSettled();
        return view;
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

    async measure(): Promise<Snapshot> {
        const result = await this.page.evaluate<Snapshot | { left: true }>("wycoCheck.measure()");
        if ("left" in result) {
            throw new LeftError();
        }
        return result;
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
}

function isBlank({ text, other, shapes, lines }: Measured): boolean {
    return !text && !other && !shapes && !lines;
}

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
    const problems = light.errors.map((error) => `Error: ${error}`);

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

/** Compares a view opened with its props to one that received them after opening. */
function findLatePropsProblems(normal: Measured, before: Measured, after: Measured): string[] {
    const crash = after.errors.find((error) => !normal.errors.includes(error));
    if (crash) {
        return [`Error when the view opens before its props arrive: ${crash}`];
    }

    const unchanged = after.text === before.text;
    if (unchanged && after.text !== normal.text) {
        return [
            "Props that arrive after the view opens are ignored. Read them from props, not from useState.",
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

    /** Problems with agent-supplied sample data, so a mistake there is not blamed on the view. */
    sampleProblems(input: Omit<RenderInput, "bundle">): string[] {
        const samples: unknown = input.sampleData ?? {};
        if (typeof samples !== "object" || samples === null || Array.isArray(samples)) {
            return ["sample_data: must be an object keyed by capability id or stream name"];
        }

        const sources = this.sourcesOf(input);
        return Object.entries(samples).flatMap(([id, sample]) => {
            const source = sources.get(id);
            if (!source) {
                return [`sample_data: this view has no access to "${id}"`];
            }
            if (source.stream && !Array.isArray(sample)) {
                return [`sample_data: "${id}" is a stream, so give a list of values`];
            }

            return valuesFor(source, sample).flatMap((value) => {
                const { errors } = this.validator.validate(source.schema, value);
                return errors.map((error) => `sample_data: "${id}" ${error}`);
            });
        });
    }

    private sourcesOf({
        manifest,
        registry,
    }: Pick<RenderInput, "manifest" | "registry">): Map<string, Source> {
        const sources = new Map<string, Source>();
        const { view, watcher } = manifest.components;

        for (const grant of grantsOf(manifest, "view")) {
            const capability = registry.get(grant.id);
            if (capability) {
                sources.set(grant.id, {
                    stream: capability.shape === "stream",
                    schema: projectJsonSchema(
                        capability.output_schema,
                        capability.tiers[grant.tier],
                    ),
                });
            }
        }

        if (watcher) {
            for (const id of view?.allowed_streams ?? []) {
                sources.set(id, { stream: true, schema: watcher.output_schema });
            }
        }

        return sources;
    }

    /** Checks run one at a time, so a slow view cannot make another look slow. */
    check(input: RenderInput): Promise<RenderReport> {
        const run = this.queue.then(() => this.run(input));
        this.queue = run.catch(() => {});
        return run;
    }

    private async run(input: RenderInput): Promise<RenderReport> {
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
            return await withTimeout(this.inspect(browser, input), RUN_TIMEOUT_MS);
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
        const { text, lines, shapes, called } = observations.light;

        const report: RenderReport = {
            status: "ok",
            text: text.slice(0, MAX_TEXT),
            drawn: { lines, shapes },
            called,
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

    private async observe(browser: Browser, input: RenderInput): Promise<Observations> {
        const data: ViewSetup["data"] = {};
        for (const [id, source] of this.sourcesOf(input)) {
            data[id] = {
                stream: source.stream,
                values: valuesFor(source, input.sampleData?.[id]),
            };
        }

        const propsSchema = input.manifest.components.view?.props_schema;
        let props = input.props ?? {};
        if (!input.props && propsSchema) {
            props = sampleFor(propsSchema) as Record<string, unknown>;
        }

        const openWith = (firstProps: Record<string, unknown>) =>
            OpenView.open(browser, { bundle: input.bundle, props: firstProps, data });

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

        // Agent props can be approved, or replaced, after the view is already open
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
            propsSchema ? observeLateProps() : null,
        ]);
        return { ...normal, lateProps };
    }

    async close(): Promise<void> {
        clearTimeout(this.idle);
        const browser = await this.browser?.catch(() => null);
        this.browser = null;
        await browser?.kill();
    }
}
