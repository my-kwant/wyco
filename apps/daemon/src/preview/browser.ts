import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { HOST_PAGE } from "./render-scripts.js";

const BROWSER_NAMES = [
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
    "microsoft-edge",
];

const BROWSER_PATHS = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
];

/**
 * Flags for a browser that can reach nothing but `except`, such as "127.0.0.1:3000". A page's own policy
 * can't do that for the view in it: it doesn't cover WebRTC, nor hosts that a page connects to in advance.
 */
export function noNetwork(...except: string[]): string[] {
    return [
        // Every connection goes to a proxy that does not exist
        "--proxy-server=http://127.0.0.1:9",
        `--proxy-bypass-list=${["<-loopback>", ...except].join(";")}`,
        // WebRTC would go around the proxy
        "--webrtc-ip-handling-policy=disable_non_proxied_udp",
    ];
}

const BROWSER_FLAGS = [
    "--headless=new",
    "--remote-debugging-pipe",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-gpu",
    "--disable-extensions",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-sync",
    "--mute-audio",
    ...noNetwork(),
];

/** Finds an installed Chrome or Chromium. wyco never downloads one. */
export function findBrowser(): string | null {
    if (process.env.WYCO_BROWSER) {
        return process.env.WYCO_BROWSER;
    }

    const folders = (process.env.PATH ?? "").split(path.delimiter);
    const inPath = folders.flatMap((dir) => BROWSER_NAMES.map((name) => path.join(dir, name)));
    return [...inPath, ...BROWSER_PATHS].find((file) => fs.existsSync(file)) ?? null;
}

type Reply = Record<string, any>;

interface PendingCall {
    resolve: (result: Reply) => void;
    reject: (error: Error) => void;
}

/** One headless browser, spoken to over the DevTools protocol through a pipe. */
/** Waits for the page that views open in. */
const LOADED = `new Promise((resolve) => {
    if (location.protocol === "file:" && document.readyState === "complete") {
        resolve();
    } else {
        addEventListener("load", () => resolve());
    }
})`;

export class Browser {
    private readonly profile: string;
    private readonly proc: ChildProcess;
    private readonly input: Writable;
    private readonly gone: Promise<void>;

    private readonly pending = new Map<number, PendingCall>();
    private nextId = 1;
    closed = false;

    constructor(executable: string) {
        this.profile = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-render-"));
        fs.writeFileSync(path.join(this.profile, "host.html"), HOST_PAGE);

        // The browser's own sandbox stays on: the view is code an agent wrote
        this.proc = spawn(
            executable,
            [...BROWSER_FLAGS, `--user-data-dir=${this.profile}`, "about:blank"],
            { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] },
        );

        this.input = this.proc.stdio[3] as Writable;
        this.input.on("error", () => { });
        this.readReplies(this.proc.stdio[4] as Readable);

        this.gone = this.waitForExit().then(() => this.deleteProfile());
    }

    send(method: string, params: object = {}, sessionId?: string): Promise<Reply> {
        if (this.closed) {
            return Promise.reject(new Error("The browser closed"));
        }

        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            this.input.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
        });
    }

    async open(): Promise<Page> {
        // A file, because it counts as a secure page like the shell does, and because Chrome
        // aborts on a sandboxed frame inside about:blank
        const url = pathToFileURL(path.join(this.profile, "host.html")).href;

        // Its own window, because Chrome does not lay out a tab that is behind another
        const { targetId } = await this.send("Target.createTarget", { url, newWindow: true });
        const { sessionId } = await this.send("Target.attachToTarget", { targetId, flatten: true });
        const page = new Page(this, targetId, sessionId);
        // It is an empty one for a moment, and what waits there fails once this one opens
        await page.evaluate(LOADED).catch(() => page.evaluate(LOADED));
        return page;
    }

    /** Resolves once the process is gone and its profile is deleted. */
    kill(): Promise<void> {
        this.proc.kill("SIGKILL");
        return this.gone;
    }

    private readReplies(output: Readable): void {
        let buffer = "";

        output.setEncoding("utf8");
        output.on("data", (chunk: string) => {
            const messages = (buffer + chunk).split("\0");
            buffer = messages.pop() ?? "";
            for (const message of messages) {
                this.settle(JSON.parse(message) as Reply);
            }
        });
    }

    private settle(message: Reply): void {
        const call = this.pending.get(message.id);
        if (!call) {
            return;
        }

        this.pending.delete(message.id);
        if (message.error) {
            call.reject(new Error(message.error.message));
        } else {
            call.resolve(message.result);
        }
    }

    private waitForExit(): Promise<void> {
        return new Promise((resolve) => {
            const end = (why: string) => {
                this.closed = true;
                for (const { reject } of this.pending.values()) {
                    reject(new Error(`The browser closed (${why})`));
                }
                this.pending.clear();
                resolve();
            };

            this.proc.once("error", (err) => end(err.message));
            this.proc.once("exit", (code, signal) => end(signal ?? `code ${code}`));
        });
    }

    /** The browser's child processes outlive it briefly, and can write to the folder again. */
    private async deleteProfile(): Promise<void> {
        for (let attempt = 0; attempt < 10; attempt++) {
            await fs.promises.rm(this.profile, { recursive: true, force: true }).catch(() => { });
            await sleep(100);
            if (!fs.existsSync(this.profile)) {
                return;
            }
        }
    }
}

export class Page {
    constructor(
        private readonly browser: Browser,
        private readonly targetId: string,
        private readonly sessionId: string,
    ) { }

    async evaluate<T>(expression: string): Promise<T> {
        const { result, exceptionDetails } = await this.browser.send(
            "Runtime.evaluate",
            { expression, awaitPromise: true, returnByValue: true },
            this.sessionId,
        );
        if (exceptionDetails) {
            throw new Error(exceptionDetails.text);
        }
        return result.value as T;
    }

    async setTheme(scheme: "light" | "dark"): Promise<void> {
        const features = [
            { name: "prefers-color-scheme", value: scheme },
            { name: "prefers-reduced-motion", value: "reduce" },
        ];
        await this.browser.send("Emulation.setEmulatedMedia", { features }, this.sessionId);
    }

    /** A PNG of a part of the page, in base64. */
    async takePicture(part: { x: number; y: number; width: number; height: number }): Promise<string> {
        const params = { format: "png", captureBeyondViewport: true, clip: { ...part, scale: 1 } };
        const { data } = await this.browser.send("Page.captureScreenshot", params, this.sessionId);
        return data as string;
    }

    async close(): Promise<void> {
        await this.browser.send("Target.closeTarget", { targetId: this.targetId }).catch(() => { });
    }
}
