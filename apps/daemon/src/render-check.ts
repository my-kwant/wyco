import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import type { ApplicationManifest, CapabilityDescriptor, JsonSchema } from "@wyco/core";
import { VIEW_SRCDOC } from "@wyco/core/view";
import { projectJsonSchema } from "./projector.js";
import { sampleFor } from "./sample.js";
import { SchemaValidator } from "./validator.js";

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
const MIN_CONTRAST = 2.5;
const MAX_TEXT = 1500;

/** Finds an installed Chrome or Chromium. wyco never downloads one. */
export function findBrowser(): string | null {
    if (process.env.WYCO_BROWSER) return process.env.WYCO_BROWSER;
    const names = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge"];
    const inPath = (process.env.PATH ?? "")
        .split(path.delimiter)
        .flatMap((dir) => names.map((name) => path.join(dir, name)));
    const apps = [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
        "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    ];
    return [...inPath, ...apps].find((file) => fs.existsSync(file)) ?? null;
}

/** Runs in the view's frame before its bundle: collects errors, and measures on request. */
const PROBE = `(() => {
  const errors = [];
  const note = (e) => errors.push(String((e && e.message) || e).slice(0, 300));
  addEventListener("error", (ev) => note(ev.error || ev.message));
  addEventListener("unhandledrejection", (ev) => note(ev.reason));
  const canvas = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  const rgba = (css) => {
    canvas.clearRect(0, 0, 1, 1);
    canvas.fillStyle = "#000";
    canvas.fillStyle = css;
    canvas.fillRect(0, 0, 1, 1);
    return [...canvas.getImageData(0, 0, 1, 1).data];
  };
  const light = ([r, g, b]) => {
    const [x, y, z] = [r, g, b].map((v) => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    return 0.2126 * x + 0.7152 * y + 0.0722 * z;
  };
  // The colour behind an element, or null when it can't be told
  const behind = (el) => {
    for (; el; el = el.parentElement) {
      const style = getComputedStyle(el);
      if (style.backgroundImage !== "none") return null;
      const color = rgba(style.backgroundColor);
      if (color[3] === 255) return color;
      if (color[3] > 0) return null;
    }
    return null;
  };
  const measure = () => {
    const root = document.getElementById("root");
    const faint = [];
    for (const el of root.querySelectorAll("*")) {
      const own = [...el.childNodes].filter((c) => c.nodeType === 3).map((c) => c.data).join("").trim();
      const box = el.getBoundingClientRect();
      if (!own || !box.width || !box.height || el.closest(":disabled, option, style, script")) continue;
      const svg = el.closest("svg");
      if (svg && !el.closest(".recharts-cartesian-axis-tick-label")) continue; // may sit on a bar or slice
      const style = getComputedStyle(el);
      const back = behind(svg ? svg.parentElement : el);
      const front = rgba(svg ? style.fill : style.color);
      if (!back || front[3] < 255) continue;
      const [a, b] = [light(front), light(back)].sort((x, y) => y - x);
      const ratio = (a + 0.05) / (b + 0.05);
      if (ratio < ${MIN_CONTRAST}) faint.push(own.slice(0, 40));
    }
    let lines = 0, shapes = 0, emptyCharts = 0;
    for (const svg of root.querySelectorAll("svg")) {
      const area = svg.getBoundingClientRect();
      if (area.width < 40 || area.height < 40) continue; // an icon
      let marks = 0;
      for (const el of svg.querySelectorAll("path, polyline, polygon, rect, circle")) {
        if (el.closest("defs, clipPath, mask, .recharts-cartesian-axis, .recharts-cartesian-axis-tick-label, .recharts-cartesian-grid, .recharts-legend-wrapper")) continue;
        const style = getComputedStyle(el);
        const box = el.getBoundingClientRect();
        const filled = style.fill !== "none" && rgba(style.fill)[3] > 0;
        if (filled && box.width * box.height >= 4) { shapes++; marks++; }
        else if (!filled && style.stroke !== "none" && el.getTotalLength && el.getTotalLength() >= 20) { lines++; marks++; }
      }
      if (!marks && svg.closest(".recharts-wrapper")) emptyCharts++;
    }
    const other = root.querySelectorAll("canvas, img, input, button, progress, meter, select, textarea").length;
    return {
      text: root.innerText.replace(/[ \\t]+/g, " ").replace(/\\s*\\n\\s*/g, "\\n").trim(),
      lines, shapes, emptyCharts, other, faint, errors: [...new Set(errors)],
      wide: document.documentElement.scrollWidth > innerWidth + 1,
      charts: root.querySelectorAll(".recharts-responsive-container").length - root.querySelectorAll(".recharts-surface").length,
    };
  };
  addEventListener("message", (ev) => {
    if (ev.data && ev.data.type === "wyco:probe") {
      ev.source.postMessage({ type: "wyco:probed", id: ev.data.id, result: measure() }, "*");
    }
  });
})();`;

interface Measured {
    text: string;
    lines: number;
    shapes: number;
    emptyCharts: number;
    other: number;
    faint: string[];
    errors: string[];
    wide: boolean;
    charts: number;
}

/**
 * Runs in the hosting page, in place of the shell: the same sandbox and message channel, but
 * every answer comes from the made-up `data`.
 */
const HOST = `(({ doc, bundle, props, data }) => {
  const frame = document.createElement("iframe");
  frame.sandbox = "allow-scripts";
  frame.style.cssText = "width:640px;height:800px;border:0";
  frame.srcdoc = doc;
  const { port1: port, port2 } = new MessageChannel();
  const called = new Set(), closed = new Set(), turn = {};
  // A source usually repeats what it was asked for, such as the symbol of a quote
  const echo = (value, input, i = 0) => {
    if (Array.isArray(value)) return value.map((v, k) => echo(v, input, k));
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).map(([key, v]) => {
      const asked = input?.[key] ?? (Array.isArray(input?.[key + "s"]) ? input[key + "s"][i % input[key + "s"].length] : undefined);
      return [key, asked !== undefined && typeof asked === typeof v && typeof v !== "object" ? asked : echo(v, input, i)];
    }));
  };
  port.onmessage = ({ data: frame }) => {
    if (frame.type === "cancel") return void closed.add(frame.req_id);
    if (frame.type !== "invoke" && frame.type !== "subscribe_stream") return;
    const id = frame.capability_id ?? frame.stream_id;
    called.add(id);
    const source = data[id];
    const send = (m, ms) => setTimeout(() => closed.has(frame.req_id) || port.postMessage({ req_id: frame.req_id, ...m }), ms);
    if (!source) return void send({ type: "error", code: "NOT_GRANTED", message: id + " is not granted to this view" }, 20);
    if (source.stream) {
      source.values.forEach((v, i) => send({ type: "data", signal: { value: echo(v, frame.input) } }, 30 + i * 60));
    } else {
      const n = (turn[id] = (turn[id] ?? -1) + 1);
      send({ type: "data", signal: { value: echo(source.values[n % source.values.length], frame.input) } }, 30);
      send({ type: "complete" }, 31);
    }
  };
  const loaded = new Promise((resolve) => (frame.onload = resolve)).then(() => {
    frame.contentWindow.postMessage({ type: "wyco:init", bundle, props }, "*", [port2]);
  });
  document.body.append(frame);
  // A second load means the view tried to leave, which ends it here and in the shell
  const left = loaded.then(() => new Promise((resolve) => (frame.onload = () => resolve({ left: true }))));
  let probes = 0;
  globalThis.wycoCheck = {
    setProps: (next) => frame.contentWindow.postMessage({ type: "wyco:props", props: next }, "*"),
    measure: () => Promise.race([left, new Promise((resolve) => {
      const id = ++probes;
      addEventListener("message", function done(ev) {
        if (ev.source !== frame.contentWindow || ev.data?.type !== "wyco:probed" || ev.data.id !== id) return;
        removeEventListener("message", done);
        resolve({ ...ev.data.result, called: [...called] });
      });
      frame.contentWindow.postMessage({ type: "wyco:probe", id }, "*");
    })]),
  };
  return loaded;
})`;

/** As in the shell, the view cannot navigate its own frame. */
const HOST_PAGE = `<!doctype html><meta http-equiv="Content-Security-Policy" content="frame-src 'none'"><body></body>`;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** One headless browser, spoken to over the DevTools protocol through a pipe. */
class Browser {
    private readonly pending = new Map<
        number,
        { resolve: (v: Record<string, any>) => void; reject: (e: Error) => void }
    >();
    private readonly input: Writable;
    private readonly profile: string;
    private readonly proc: ChildProcess;
    private nextId = 1;
    private readonly gone: Promise<void>;
    closed = false;

    constructor(executable: string) {
        this.profile = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-render-"));
        fs.writeFileSync(path.join(this.profile, "host.html"), HOST_PAGE);
        // The browser's own sandbox stays on: the view is code an agent wrote.
        // Every connection goes to a proxy that does not exist, so nothing can leave.
        this.proc = spawn(
            executable,
            [
                "--headless=new",
                "--remote-debugging-pipe",
                `--user-data-dir=${this.profile}`,
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-gpu",
                "--disable-extensions",
                "--disable-background-networking",
                "--disable-component-update",
                "--disable-sync",
                "--mute-audio",
                "--proxy-server=http://127.0.0.1:9",
                "--proxy-bypass-list=<-loopback>",
                "about:blank",
            ],
            { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] },
        );
        this.input = this.proc.stdio[3] as Writable;
        this.input.on("error", () => {});
        const output = this.proc.stdio[4] as Readable;
        output.setEncoding("utf8");
        let buffer = "";
        output.on("data", (chunk: string) => {
            buffer += chunk;
            for (let end = buffer.indexOf("\0"); end >= 0; end = buffer.indexOf("\0")) {
                const message = JSON.parse(buffer.slice(0, end)) as Record<string, any>;
                buffer = buffer.slice(end + 1);
                const entry = this.pending.get(message.id);
                if (!entry) continue;
                this.pending.delete(message.id);
                if (message.error) entry.reject(new Error(message.error.message));
                else entry.resolve(message.result);
            }
        });
        const end = (cause: Error | number | null, signal?: string | null) => {
            this.closed = true;
            const why = cause instanceof Error ? cause.message : (signal ?? `code ${cause}`);
            for (const { reject } of this.pending.values()) {
                reject(new Error(`The browser closed (${why})`));
            }
            this.pending.clear();
        };
        this.gone = new Promise<void>((resolve) => {
            this.proc.once("error", (err) => (end(err), resolve()));
            this.proc.once("exit", (code, signal) => (end(code, signal), resolve()));
        }).then(async () => {
            // Its child processes outlive it briefly, and can write to the folder again
            for (let i = 0; i < 10; i++) {
                await fs.promises.rm(this.profile, { recursive: true, force: true }).catch(() => {});
                await sleep(100);
                if (!fs.existsSync(this.profile)) return;
            }
        });
    }

    send(method: string, params: object = {}, sessionId?: string): Promise<Record<string, any>> {
        if (this.closed) return Promise.reject(new Error("The browser closed"));
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            this.input.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
        });
    }

    async open() {
        // A file, because it counts as a secure page like the shell does, and because Chrome
        // aborts on a sandboxed frame inside about:blank
        const url = pathToFileURL(path.join(this.profile, "host.html")).href;
        // Its own window, because Chrome does not lay out a tab that is behind another
        const { targetId } = await this.send("Target.createTarget", { url, newWindow: true });
        const { sessionId } = await this.send("Target.attachToTarget", { targetId, flatten: true });
        return {
            evaluate: async <T>(expression: string): Promise<T> => {
                const { result, exceptionDetails } = await this.send(
                    "Runtime.evaluate",
                    { expression, awaitPromise: true, returnByValue: true },
                    sessionId,
                );
                if (exceptionDetails) throw new Error(exceptionDetails.text);
                return result.value as T;
            },
            theme: (scheme: "light" | "dark") =>
                this.send(
                    "Emulation.setEmulatedMedia",
                    {
                        features: [
                            { name: "prefers-color-scheme", value: scheme },
                            { name: "prefers-reduced-motion", value: "reduce" },
                        ],
                    },
                    sessionId,
                ),
            close: () => this.send("Target.closeTarget", { targetId }).catch(() => {}),
        };
    }

    /** Resolves once the process is gone and its profile is deleted. */
    kill(): Promise<void> {
        this.proc.kill("SIGKILL");
        return this.gone;
    }
}

class TimeoutError extends Error {}
/** The view tried to open another page. */
class LeftError extends Error {}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
    let timer: NodeJS.Timeout;
    return Promise.race([
        work,
        new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new TimeoutError("timed out")), ms);
        }),
    ]).finally(() => clearTimeout(timer));
}

interface Source {
    stream: boolean;
    values: unknown[];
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
        const schemas = this.schemas(input);
        return Object.entries(samples).flatMap(([id, value]) => {
            const source = schemas.get(id);
            if (!source) return [`sample_data: this view has no access to "${id}"`];
            const values = source.stream ? value : [value];
            if (!Array.isArray(values)) return [`sample_data: "${id}" is a stream, so give a list of values`];
            return values.flatMap((v) =>
                this.validator
                    .validate(source.schema, v)
                    .errors.map((e) => `sample_data: "${id}" ${e}`),
            );
        });
    }

    private schemas({ manifest, registry }: Pick<RenderInput, "manifest" | "registry">) {
        const found = new Map<string, { stream: boolean; schema: JsonSchema }>();
        const view = manifest.components.view;
        for (const id of view?.allowed_capabilities ?? []) {
            const cap = registry.get(id);
            const grant = manifest.capabilities.find((g) => g.id === id);
            if (cap && grant) {
                found.set(id, {
                    stream: cap.shape === "stream",
                    schema: projectJsonSchema(cap.output_schema, cap.tiers[grant.tier]),
                });
            }
        }
        const watcher = manifest.components.watcher;
        for (const id of watcher ? (view?.allowed_streams ?? []) : []) {
            found.set(id, { stream: true, schema: watcher!.output_schema });
        }
        return found;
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
            // It may have crashed or been closed since the last check
            if ((await this.browser)?.closed) this.browser = null;
            this.browser ??= withTimeout(this.launch(executable), LAUNCH_TIMEOUT_MS);
            browser = await this.browser;
        } catch (err) {
            this.browser = null;
            return {
                status: "not_checked",
                reason: `The browser did not start: ${err instanceof Error ? err.message : String(err)}`,
            };
        }
        try {
            return await withTimeout(this.inspect(browser, input), RUN_TIMEOUT_MS);
        } catch (err) {
            void browser.kill();
            this.browser = null;
            const problem =
                err instanceof TimeoutError
                    ? "The view stopped responding, perhaps in an endless loop."
                    : err instanceof LeftError
                      ? "The view tried to open another page. The sandbox blocks that, and the view goes blank."
                      : null;
            return problem
                ? { status: "problems", problems: [problem] }
                : { status: "not_checked", reason: err instanceof Error ? err.message : String(err) };
        } finally {
            this.idle = setTimeout(() => void this.close(), IDLE_MS);
            this.idle.unref();
        }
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
        const data: Record<string, Source> = {};
        for (const [id, { stream, schema }] of this.schemas(input)) {
            const supplied = input.sampleData?.[id];
            data[id] = {
                stream,
                values:
                    supplied !== undefined
                        ? stream
                            ? (supplied as unknown[])
                            : [supplied]
                        : Array.from({ length: stream ? 4 : 1 }, (_, n) => sampleFor(schema, n)),
            };
        }
        const propsSchema = input.manifest.components.view?.props_schema;
        const props =
            input.props ?? (propsSchema ? (sampleFor(propsSchema) as Record<string, unknown>) : {});
        const doc = VIEW_SRCDOC.replace("<body>", () => `<body><script>${PROBE}</script>`);

        const open = async (first: object) => {
            const page = await browser.open();
            await page.theme("light");
            const args = JSON.stringify({ doc, bundle: input.bundle, props: first, data });
            await page.evaluate(
                `new Promise((r) => document.readyState === "complete" ? r() : addEventListener("load", () => r()))`,
            );
            await page.evaluate(`${HOST}(${args})`);
            const measure = async () => {
                const result = await page.evaluate<
                    (Measured & { called: string[]; left?: undefined }) | { left: true }
                >("wycoCheck.measure()");
                if (result.left) throw new LeftError();
                return result;
            };
            // Wait for something to appear, then for data and layout to settle
            for (let i = 0; i < 20; i++) {
                const { text, other, shapes, lines, errors } = await measure();
                if (text || other || shapes || lines || errors.length > 0) break;
                await sleep(100);
            }
            await sleep(600);
            return { page, measure };
        };

        const normal = async () => {
            const { page, measure } = await open(props);
            const seen = await measure();
            await page.theme("dark");
            await sleep(100);
            const dark = await measure();
            await page.close();
            return { seen, dark };
        };
        // Agent props can be approved, or replaced, after the view is already open
        const late = async () => {
            const { page, measure } = await open({});
            const before = await measure();
            await page.evaluate(`wycoCheck.setProps(${JSON.stringify(props)})`);
            await sleep(600);
            const after = await measure();
            await page.close();
            return { before, after };
        };
        const [{ seen, dark }, lateProps] = await Promise.all([
            normal(),
            propsSchema ? late() : null,
        ]);

        const problems = seen.errors.map((e) => `Error: ${e}`);
        if (!seen.errors.length && !seen.text && !seen.other && !seen.shapes && !seen.lines) {
            problems.push("Nothing is visible.");
        }
        if (seen.emptyCharts > 0) {
            problems.push(`${seen.emptyCharts} chart(s) show no data. Check dataKey and the data passed in.`);
        }
        if (seen.charts > 0) {
            problems.push("A ResponsiveContainer has no size, so its chart is missing. Give it a height in pixels.");
        }
        if (seen.wide) problems.push("The view is wider than a 640px frame and scrolls sideways.");
        for (const [scheme, { faint }] of [["light", seen], ["dark", dark]] as const) {
            if (faint.length > 0) {
                const some = [...new Set(faint)].slice(0, 3).map((t) => `"${t}"`).join(", ");
                problems.push(`Hard to read in ${scheme} mode: ${some}. Use the shared colour variables.`);
            }
        }

        if (lateProps) {
            const { before, after } = lateProps;
            const crashed = after.errors.find((e) => !seen.errors.includes(e));
            if (crashed) {
                problems.push(`Error when the view opens before its props arrive: ${crashed}`);
            } else if (after.text === before.text && after.text !== seen.text) {
                problems.push("Props that arrive after the view opens are ignored. Read them from props, not from useState.");
            }
        }

        return {
            status: problems.length > 0 ? "problems" : "ok",
            ...(problems.length > 0 ? { problems } : {}),
            text: seen.text.slice(0, MAX_TEXT),
            drawn: { lines: seen.lines, shapes: seen.shapes },
            called: seen.called,
        };
    }

    async close(): Promise<void> {
        clearTimeout(this.idle);
        const browser = await this.browser?.catch(() => null);
        this.browser = null;
        await browser?.kill();
    }
}
