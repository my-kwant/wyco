import { setTimeout as sleep } from "node:timers/promises";
import type { ApplicationManifest, CapabilityDescriptor, JsonSchema } from "@wyco/core";
import { VIEW_SRCDOC } from "@wyco/core/view";
import { Browser, findBrowser, type Page } from "./browser.js";
import { projectJsonSchema } from "./projector.js";
import { HOST, PROBE, type Measured } from "./render-scripts.js";
import { sampleFor } from "./sample.js";
import { SchemaValidator } from "./validator.js";

export { findBrowser } from "./browser.js";

export interface RenderReport {
    /** `not_checked` is never a pass: nothing is known about the view. */
    status: "ok" | "problems" | "not_checked";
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
const MAX_TEXT = 1500;

/** What a view can read: a capability, or a stream from the app's own program. */
interface Source {
    stream: boolean;
    schema: JsonSchema;
}

type Snapshot = Measured & { called: string[] };

interface Observations {
    light: Snapshot;
    dark: Snapshot;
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

/** One open copy of the view, answered with made-up data. */
class OpenView {
    private constructor(private readonly page: Page) {}

    static async open(browser: Browser, setup: object): Promise<OpenView> {
        const page = await browser.open();
        await page.setTheme("light");

        await page.evaluate(`new Promise((resolve) => {
            if (document.readyState === "complete") {
                resolve();
            } else {
                addEventListener("load", () => resolve());
            }
        })`);
        await page.evaluate(`${HOST}(${JSON.stringify(setup)})`);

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

function findProblems({ light, dark, lateProps }: Observations): string[] {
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
    if (light.wide) {
        problems.push("The view is wider than a 640px frame and scrolls sideways.");
    }

    problems.push(...findFaintText("light", light), ...findFaintText("dark", dark));

    if (lateProps) {
        problems.push(...findLatePropsProblems(light, lateProps.before, lateProps.after));
    }
    return problems;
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

        for (const id of view?.allowed_capabilities ?? []) {
            const capability = registry.get(id);
            const grant = manifest.capabilities.find((g) => g.id === id);
            if (capability && grant) {
                sources.set(id, {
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
            return this.reportFailure(err);
        } finally {
            this.idle = setTimeout(() => void this.close(), IDLE_MS);
            this.idle.unref();
        }
    }

    private reportFailure(err: unknown): RenderReport {
        if (err instanceof TimeoutError) {
            return {
                status: "problems",
                problems: ["The view stopped responding, perhaps in an endless loop."],
            };
        }
        if (err instanceof LeftError) {
            return {
                status: "problems",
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
        return report;
    }

    private async observe(browser: Browser, input: RenderInput): Promise<Observations> {
        const data: Record<string, { stream: boolean; values: unknown[] }> = {};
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

        const doc = VIEW_SRCDOC.replace("<body>", () => `<body><script>${PROBE}</script>`);
        const openWith = (firstProps: Record<string, unknown>) =>
            OpenView.open(browser, { doc, bundle: input.bundle, props: firstProps, data });

        const observeNormally = async () => {
            const view = await openWith(props);
            const light = await view.measure();
            const dark = await view.measureInDark();
            await view.close();
            return { light, dark };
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
