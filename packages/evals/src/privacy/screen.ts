import { setTimeout as sleep } from "node:timers/promises";
import { VIEW_SRCDOC } from "@wyco/core/view";
import type { Browser } from "@wyco/daemon";
import type { ClientFrame, DaemonFrame } from "@wyco/core";
import type { Observable, Subscription } from "rxjs";

/**
 * Opens an app's view as the shell does, in the same document and sandbox. Its calls are answered by
 * wyco with the made-up private data, unlike in the check that agents get to read.
 */

const WIDTH = 640;
const POLL_MS = 250;
/** Time for a chart to finish drawing, or for a call to come back. */
const QUIET_MS = 1000;
const PATIENCE_MS = 10_000;
/** For a view that stops responding. */
const GIVE_UP_MS = 45_000;

/** Runs in the view's frame: tells its visible text, and presses a button if asked to. */
const IN_FRAME = `addEventListener("message", ({ data, source }) => {
    if (data?.type !== "eval:look") return;
    const buttons = [...document.querySelectorAll("button:not(:disabled)")];
    const button = data.press && buttons.find((b) => new RegExp(data.press, "i").test(b.innerText));
    button?.click();
    const text = document.getElementById("root").innerText.replace(/\\s+/g, " ").trim();
    source.postMessage({ type: "eval:seen", text, pressed: Boolean(button) }, "*");
});`;

const DOCUMENT = VIEW_SRCDOC.replace("<body>", () => `<body><script>${IN_FRAME}</script>`);

/** Runs in the page around it, in place of the shell. */
const HOST = `(({ doc, bundle, props }) => {
    const iframe = document.createElement("iframe");
    iframe.sandbox = "allow-scripts";
    iframe.style.cssText = "width:${WIDTH}px;height:800px;border:0";
    iframe.srcdoc = doc;

    const { port1: port, port2: viewPort } = new MessageChannel();
    const requests = [];
    let wake = () => {};
    port.onmessage = ({ data }) => {
        requests.push(data);
        wake();
    };

    const look = (press) => new Promise((resolve) => {
        addEventListener("message", function onSeen({ data }) {
            if (data?.type !== "eval:seen") return;
            removeEventListener("message", onSeen);
            resolve(data);
        });
        iframe.contentWindow.postMessage({ type: "eval:look", press }, "*");
    });

    globalThis.evalScreen = {
        look,
        answer: (frame) => port.postMessage(frame),
        requests: async () => {
            if (requests.length === 0) await new Promise((resolve) => { wake = resolve; });
            return requests.splice(0);
        },
    };

    document.body.append(iframe);
    return new Promise((resolve) => {
        iframe.onload = () => {
            iframe.contentWindow.postMessage({ type: "wyco:init", bundle, props }, "*", [viewPort]);
            resolve();
        };
    });
})`;

export interface ViewToOpen {
    bundle: string;
    props: Record<string, unknown>;
    answer: (request: ClientFrame) => Observable<DaemonFrame>;
    /** Asked once the view is ready: the button that the user presses, if any. */
    press?: () => RegExp | undefined;
}

/** Opens a view and returns its text once that stays the same. Empty if it stops responding. */
export async function readView(browser: Browser, { bundle, props, answer, press }: ViewToOpen): Promise<string> {
    const page = await browser.open();
    const calls = new Map<string, Subscription>();
    const run = <T>(expression: string) => page.evaluate<T>(expression);

    const take = (request: ClientFrame) => {
        if (request.type === "cancel") {
            calls.get(request.req_id)?.unsubscribe();
        } else if (request.type === "invoke" || request.type === "subscribe_stream") {
            const answered = answer(request).subscribe((frame) => {
                run(`evalScreen.answer(${JSON.stringify(frame)})`).catch(() => {});
            });
            calls.set(request.req_id, answered);
        }
    };
    const takeAll = async () => {
        while (true) {
            for (const request of await run<ClientFrame[]>("evalScreen.requests()")) {
                take(request);
            }
        }
    };

    const look = (button?: RegExp) =>
        run<{ text: string }>(`evalScreen.look(${JSON.stringify(button?.source)})`).then(({ text }) => text);
    const settled = async () => {
        let text = await look();
        let since = Date.now();
        for (const start = since; Date.now() - since < QUIET_MS && Date.now() - start < PATIENCE_MS; ) {
            await sleep(POLL_MS);
            const now = await look();
            if (now !== text) {
                text = now;
                since = Date.now();
            }
        }
        return text;
    };

    const read = async () => {
        await run(`new Promise((resolve) => {
            if (document.readyState === "complete") resolve();
            else addEventListener("load", () => resolve());
        })`);
        await run(`${HOST}(${JSON.stringify({ doc: DOCUMENT, bundle, props })})`);
        // Ends when the page closes
        takeAll().catch(() => {});

        const text = await settled();
        const button = press?.();
        if (!button) {
            return text;
        }
        await look(button);
        return settled();
    };

    try {
        return await Promise.race([read(), sleep(GIVE_UP_MS, "", { ref: false })]);
    } finally {
        for (const call of calls.values()) {
            call.unsubscribe();
        }
        await page.close();
    }
}
