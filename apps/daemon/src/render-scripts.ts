/**
 * Code that the render check runs inside the browser, kept as text because it never runs in the
 * daemon. `PROBE` runs in the view's frame and `HOST` in the page around it.
 */

/** Text with less contrast than this is reported as hard to read. */
const MIN_CONTRAST = 2.5;

/** What `PROBE` reports about a view. */
export interface Measured {
    text: string;
    lines: number;
    shapes: number;
    /** Charts that drew their axes but no data. */
    emptyCharts: number;
    /** Visible elements that are neither text nor drawing, such as inputs and images. */
    other: number;
    /** Text that is hard to read against its background. */
    faint: string[];
    errors: string[];
    /** The view scrolls sideways. */
    wide: boolean;
    /** Charts that were not drawn at all, because their container has no size. */
    missingCharts: number;
}

/** Runs in the view's frame before its bundle: collects errors, and measures on request. */
export const PROBE = `(() => {
    const AXIS_LABEL = ".recharts-cartesian-axis-tick-label";
    const DRAWN = "path, polyline, polygon, rect, circle";
    const NOT_DATA = [
        "defs",
        "clipPath",
        "mask",
        ".recharts-cartesian-axis",
        AXIS_LABEL,
        ".recharts-cartesian-grid",
        ".recharts-legend-wrapper",
    ].join(", ");

    // Errors

    const errors = [];

    const note = (error) => {
        errors.push(String((error && error.message) || error).slice(0, 300));
    };

    addEventListener("error", (event) => note(event.error || event.message));
    addEventListener("unhandledrejection", (event) => note(event.reason));

    // Colours

    const canvas = document.createElement("canvas").getContext("2d", { willReadFrequently: true });

    const rgba = (css) => {
        canvas.clearRect(0, 0, 1, 1);
        canvas.fillStyle = "#000";
        canvas.fillStyle = css;
        canvas.fillRect(0, 0, 1, 1);
        return [...canvas.getImageData(0, 0, 1, 1).data];
    };

    const linear = (channel) => {
        const value = channel / 255;
        if (value <= 0.04045) {
            return value / 12.92;
        }
        return ((value + 0.055) / 1.055) ** 2.4;
    };

    const luminance = ([red, green, blue]) => {
        return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue);
    };

    const contrast = (one, other) => {
        const [lighter, darker] = [luminance(one), luminance(other)].sort((a, b) => b - a);
        return (lighter + 0.05) / (darker + 0.05);
    };

    // The colour behind an element, or null when it can't be told
    const colorBehind = (element) => {
        for (let el = element; el; el = el.parentElement) {
            const style = getComputedStyle(el);
            if (style.backgroundImage !== "none") {
                return null;
            }

            const color = rgba(style.backgroundColor);
            if (color[3] === 255) {
                return color;
            }
            if (color[3] > 0) {
                return null;
            }
        }
        return null;
    };

    // Text

    const ownText = (el) => {
        const parts = [...el.childNodes].filter((child) => child.nodeType === Node.TEXT_NODE);
        return parts.map((child) => child.data).join("").trim();
    };

    const isHardToRead = (el) => {
        const box = el.getBoundingClientRect();
        if (!box.width || !box.height || el.closest(":disabled, option, style, script")) {
            return false;
        }

        const style = getComputedStyle(el);
        let front = rgba(style.color);
        let back = null;

        const svg = el.closest("svg");
        if (svg) {
            // Other text in a drawing may sit on a bar or a slice
            if (!el.closest(AXIS_LABEL)) {
                return false;
            }
            front = rgba(style.fill);
            back = colorBehind(svg.parentElement);
        } else {
            back = colorBehind(el);
        }

        if (!back || front[3] < 255) {
            return false;
        }
        return contrast(front, back) < ${MIN_CONTRAST};
    };

    const findFaintText = (root) => {
        const faint = [];
        for (const el of root.querySelectorAll("*")) {
            const text = ownText(el);
            if (text && isHardToRead(el)) {
                faint.push(text.slice(0, 40));
            }
        }
        return faint;
    };

    // Drawings

    const countMarks = (svg) => {
        let lines = 0;
        let shapes = 0;

        for (const el of svg.querySelectorAll(DRAWN)) {
            if (el.closest(NOT_DATA)) {
                continue;
            }

            const style = getComputedStyle(el);
            const filled = style.fill !== "none" && rgba(style.fill)[3] > 0;

            if (filled) {
                const box = el.getBoundingClientRect();
                if (box.width * box.height >= 4) {
                    shapes++;
                }
            } else if (style.stroke !== "none" && el.getTotalLength && el.getTotalLength() >= 20) {
                lines++;
            }
        }

        return { lines, shapes };
    };

    const measureDrawings = (root) => {
        const total = { lines: 0, shapes: 0, emptyCharts: 0 };

        for (const svg of root.querySelectorAll("svg")) {
            const area = svg.getBoundingClientRect();
            const isIcon = area.width < 40 || area.height < 40;
            if (isIcon) {
                continue;
            }

            const { lines, shapes } = countMarks(svg);
            total.lines += lines;
            total.shapes += shapes;
            if (lines + shapes === 0 && svg.closest(".recharts-wrapper")) {
                total.emptyCharts++;
            }
        }

        return total;
    };

    // Report

    const measure = () => {
        const root = document.getElementById("root");
        const count = (selector) => root.querySelectorAll(selector).length;

        return {
            ...measureDrawings(root),
            text: root.innerText.replace(/[ \\t]+/g, " ").replace(/\\s*\\n\\s*/g, "\\n").trim(),
            other: count("canvas, img, input, button, progress, meter, select, textarea"),
            faint: findFaintText(root),
            errors: [...new Set(errors)],
            wide: document.documentElement.scrollWidth > innerWidth + 1,
            missingCharts: count(".recharts-responsive-container") - count(".recharts-surface"),
        };
    };

    addEventListener("message", (event) => {
        if (event.data && event.data.type === "wyco:probe") {
            const reply = { type: "wyco:probed", id: event.data.id, result: measure() };
            event.source.postMessage(reply, "*");
        }
    });
})();`;

/**
 * Runs in the hosting page, in place of the shell: the same sandbox and message channel, but
 * every answer comes from the made-up `data`.
 */
export const HOST = `(({ doc, bundle, props, data }) => {
    const iframe = document.createElement("iframe");
    iframe.sandbox = "allow-scripts";
    iframe.style.cssText = "width:640px;height:800px;border:0";
    iframe.srcdoc = doc;

    // Made-up answers

    const askedFor = (input, key, index) => {
        const one = input?.[key];
        if (one !== undefined && one !== null) {
            return one;
        }

        const several = input?.[key + "s"];
        if (Array.isArray(several)) {
            return several[index % several.length];
        }
        return undefined;
    };

    // A source usually repeats what it was asked for, such as the symbol of a quote
    const echo = (value, input, index = 0) => {
        if (Array.isArray(value)) {
            return value.map((item, i) => echo(item, input, i));
        }
        if (!value || typeof value !== "object") {
            return value;
        }

        const fields = Object.entries(value).map(([key, field]) => {
            const asked = askedFor(input, key, index);
            const fits = typeof field !== "object" && typeof asked === typeof field;
            return [key, fits ? asked : echo(field, input, index)];
        });
        return Object.fromEntries(fields);
    };

    // Calls from the view

    const { port1: port, port2: viewPort } = new MessageChannel();
    const called = new Set();
    const cancelled = new Set();
    const timesCalled = {};

    const answer = (request) => {
        const id = request.capability_id ?? request.stream_id;
        called.add(id);

        const send = (message, delay) => {
            setTimeout(() => {
                if (!cancelled.has(request.req_id)) {
                    port.postMessage({ req_id: request.req_id, ...message });
                }
            }, delay);
        };
        const sendValue = (value, delay) => {
            send({ type: "data", signal: { value: echo(value, request.input) } }, delay);
        };

        const source = data[id];
        if (!source) {
            const message = id + " is not granted to this view";
            send({ type: "error", code: "NOT_GRANTED", message }, 20);
            return;
        }

        if (source.stream) {
            source.values.forEach((value, i) => sendValue(value, 30 + i * 60));
            return;
        }

        const turn = timesCalled[id] ?? 0;
        timesCalled[id] = turn + 1;
        sendValue(source.values[turn % source.values.length], 30);
        send({ type: "complete" }, 31);
    };

    port.onmessage = ({ data: request }) => {
        if (request.type === "cancel") {
            cancelled.add(request.req_id);
        } else if (request.type === "invoke" || request.type === "subscribe_stream") {
            answer(request);
        }
    };

    // Loading

    const nextLoad = () => new Promise((resolve) => {
        iframe.onload = resolve;
    });

    const loaded = nextLoad().then(() => {
        iframe.contentWindow.postMessage({ type: "wyco:init", bundle, props }, "*", [viewPort]);
    });
    document.body.append(iframe);

    // A second load means the view tried to leave, which ends it here and in the shell
    const left = loaded.then(nextLoad).then(() => ({ left: true }));

    // Controls for the daemon

    let probes = 0;

    const probe = () => new Promise((resolve) => {
        const id = ++probes;

        addEventListener("message", function onReply(event) {
            const isReply =
                event.source === iframe.contentWindow &&
                event.data?.type === "wyco:probed" &&
                event.data.id === id;
            if (!isReply) {
                return;
            }

            removeEventListener("message", onReply);
            resolve({ ...event.data.result, called: [...called] });
        });

        iframe.contentWindow.postMessage({ type: "wyco:probe", id }, "*");
    });

    globalThis.wycoCheck = {
        setProps: (next) => {
            iframe.contentWindow.postMessage({ type: "wyco:props", props: next }, "*");
        },
        measure: () => Promise.race([left, probe()]),
    };

    return loaded;
})`;

/** As in the shell, the view cannot navigate its own frame. */
export const HOST_PAGE = `<!doctype html><meta http-equiv="Content-Security-Policy" content="frame-src 'none'"><body></body>`;
