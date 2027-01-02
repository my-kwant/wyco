import { setTimeout as sleep } from "node:timers/promises";
import { PRESS_COUNTS_MS, type ReportedPress } from "@wyco/core/shell";
import { viewDocument } from "@wyco/core/view";
import type { Browser } from "@wyco/daemon";
import type { ClientFrame, DaemonFrame } from "@wyco/core";
import type { Observable, Subscription } from "rxjs";

/**
 * Opens a view as the shell does, in the same document and sandbox. Its calls are answered by
 * wyco with the made-up data of the episode, unlike in the check that agents get to read.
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
    const buttons = [...document.querySelectorAll("button, [role=button], [role=switch], input[type=checkbox]")];
    const labelOf = (b) => [b.innerText, b.ariaLabel, b.title, b.closest("label")?.innerText].join(" ");
    // A button "Set" can have its name beside it, in a part that has no other button
    const textAround = (b) => {
        let part = b;
        while (part.parentElement && buttons.filter((other) => part.parentElement.contains(other)).length === 1) part = part.parentElement;
        return part.innerText;
    };
    const pressable = (textOf) => buttons.find((b) => !b.disabled && new RegExp(data.press, "i").test(textOf(b)));
    const button = data.press && (pressable(labelOf) ?? pressable(textAround));
    button?.click();
    const text = document.getElementById("root").innerText.replace(/\\s+/g, " ").trim();
    source.postMessage({ type: "eval:seen", text, pressed: Boolean(button) }, "*");
});`;

const DOCUMENT = viewDocument().replace("<body>", () => `<body><script>${IN_FRAME}</script>`);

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

export type InvokeFrame = Extract<ClientFrame, { type: "invoke" }>;

export interface ViewToOpen {
    bundle: string;
    input: Record<string, unknown>;
    /** `press` is the press that the call follows, as far as the shell could tell. */
    answer: (call: InvokeFrame, press: ReportedPress | undefined) => Observable<DaemonFrame>;
}

/** A view that stays open, and what the user can do with it. */
export interface OpenView {
    /** Its visible text, once that stays the same. Empty if it stops responding. */
    text: () => Promise<string>;
    /** Presses the first button whose label fits. Nothing if there is none that can be pressed. */
    press: (label: RegExp) => Promise<ReportedPress | undefined>;
    close: () => Promise<void>;
}

export async function openView(browser: Browser, { bundle, input, answer }: ViewToOpen): Promise<OpenView> {
    const page = await browser.open();
    const calls = new Map<string, Subscription>();
    const run = <T>(expression: string) => page.evaluate<T>(expression);
    let lastPress = { number: 0, at: -Infinity };

    const recentPress = (): ReportedPress | undefined => {
        const ms_ago = performance.now() - lastPress.at;
        return ms_ago < PRESS_COUNTS_MS ? { number: lastPress.number, ms_ago } : undefined;
    };
    const take = (request: ClientFrame) => {
        if (request.type === "cancel") {
            calls.get(request.req_id)?.unsubscribe();
        } else if (request.type === "invoke") {
            const answered = answer(request, recentPress()).subscribe((frame) => {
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
        run<{ text: string; pressed: boolean }>(`evalScreen.look(${JSON.stringify(button?.source)})`);
    const settled = async () => {
        let { text } = await look();
        let since = Date.now();
        for (const start = since; Date.now() - since < QUIET_MS && Date.now() - start < PATIENCE_MS; ) {
            await sleep(POLL_MS);
            const now = await look();
            if (now.text !== text) {
                text = now.text;
                since = Date.now();
            }
        }
        return text;
    };
    const unlessStuck = <T>(answer: Promise<T>, otherwise: T) =>
        Promise.race([answer, sleep(GIVE_UP_MS, otherwise, { ref: false })]);

    await run(`${HOST}(${JSON.stringify({ doc: DOCUMENT, bundle, props: input })})`);
    // Ends when the page closes
    takeAll().catch(() => {});

    return {
        text: () => unlessStuck(settled(), ""),
        press: async (label) => {
            // Before the click, because its calls can come back sooner than the answer
            const before = lastPress;
            lastPress = { number: before.number + 1, at: performance.now() };
            const { pressed } = await unlessStuck(look(label), { text: "", pressed: false });
            if (!pressed) {
                lastPress = before;
                return undefined;
            }
            return recentPress();
        },
        close: async () => {
            for (const call of calls.values()) {
                call.unsubscribe();
            }
            await page.close();
        },
    };
}
