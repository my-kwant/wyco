/**
 * Code that the render check runs inside the browser, kept as text because it never runs in the
 * daemon. `PROBE` runs in the view's frame and `HOST` in the page around it.
 */

import { MIN_COLUMN_WIDTH } from "@wyco/core/view";

/** Text with less contrast than this is reported as hard to read. */
const MIN_CONTRAST = 2.5;

/** Text fainter than this may be there for decoration, with other text on top. */
const MIN_OPACITY = 0.35;

/** In pixels. Letters have a little space beside them, so less than this only touches. */
const MIN_OVERLAP = 3;

/** How much time passes in a watched view before its requests are answered, in milliseconds. */
const STEP_MS = 100;

/** A row of columns that is not there yet, because it waits for a wider window. */
export interface StackedColumns {
    /** The `class` of the element. */
    name: string;
    /** The width it waits for, in pixels. */
    waitsFor: number;
}

/** Two texts drawn in the same place, so that neither can be read well. */
export type OverlappingTexts = [string, string];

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
    /** Of all that it shows, in pixels. The shell sizes tiles by it. */
    height: number;
    /** The view scrolls sideways. */
    wide: boolean;
    /** Charts that were not drawn at all, because their container has no size. */
    missingCharts: number;
    /** What is stacked although its columns would fit. */
    stacked: StackedColumns[];
    overlaps: OverlappingTexts[];
}

/** What `PROBE` answers to a click. */
export type Clicked =
    | { /** How many have this name. The first one was clicked. */ count: number }
    | { problem: string; /** What could be clicked instead. */ names?: string[] };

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

    // Overlapping text

    // Every line of text, without the space above and below its letters
    const findLines = (root) => {
        const lines = [];
        const range = document.createRange();
        const nodes = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);

        while (nodes.nextNode()) {
            const el = nodes.currentNode.parentElement;
            const text = ownText(el).slice(0, 40);
            if (!nodes.currentNode.data.trim()) {
                continue;
            }

            range.selectNodeContents(nodes.currentNode);
            for (const { left, right, top, height } of range.getClientRects()) {
                const letters = { left, right, top: top + height / 4, bottom: top + (height * 3) / 4 };
                lines.push({ el, text, box: letters });
            }
        }
        return lines.sort((a, b) => a.box.top - b.box.top);
    };

    const ancestorsOf = (el) => {
        const ancestors = [];
        for (let at = el; at && at.id !== "root"; at = at.parentElement) {
            ancestors.push(at);
        }
        return ancestors;
    };

    const shared = (one, other) => ({
        left: Math.max(one.left, other.left),
        right: Math.min(one.right, other.right),
        top: Math.max(one.top, other.top),
        bottom: Math.min(one.bottom, other.bottom),
    });

    const isOverlap = ({ left, right, top, bottom }) => {
        return right - left >= ${MIN_OVERLAP} && bottom - top >= 1;
    };

    // The part of a line that is not cut off or scrolled away
    const shownPart = ({ el, box }) => {
        return ancestorsOf(el)
            .filter((at) => getComputedStyle(at).overflow !== "visible")
            .reduce((part, at) => shared(part, at.getBoundingClientRect()), box);
    };

    // The box around turned text says little about where its letters are
    const isTurned = (el) => {
        if (el.closest("textPath")) {
            return true;
        }

        const matrix = el.closest("text")?.getScreenCTM();
        if (matrix && Math.abs(matrix.b) + Math.abs(matrix.c) > 0.01) {
            return true;
        }
        return ancestorsOf(el).some((at) => {
            const { transform, rotate } = getComputedStyle(at);
            const { b, c } = new DOMMatrix(transform);
            return rotate !== "none" || Math.abs(b) + Math.abs(c) > 0.01;
        });
    };

    const isPlain = (el) => {
        const style = getComputedStyle(el);
        const color = el.closest("svg") ? style.fill : style.color;
        const alpha = color.startsWith("url") ? 1 : rgba(color)[3] / 255;
        const opacity = ancestorsOf(el).reduce((all, at) => all * getComputedStyle(at).opacity, alpha);
        return style.visibility === "visible" && opacity >= ${MIN_OPACITY} && !isTurned(el);
    };

    // One text is on a surface that hides the other, such as a menu that is open
    const isCovered = (one, other, box) => {
        const hides = (at) => {
            const style = getComputedStyle(at);
            const solid = style.backgroundImage !== "none" || rgba(style.backgroundColor)[3] === 255;
            const { left, right, top, bottom } = at.getBoundingClientRect();
            const holds = left <= box.left && right >= box.right && top <= box.top && bottom >= box.bottom;
            return solid && holds;
        };
        return (
            ancestorsOf(one).some((at) => !at.contains(other) && hides(at)) ||
            ancestorsOf(other).some((at) => !at.contains(one) && hides(at))
        );
    };

    const findOverlaps = (root) => {
        const overlaps = new Map();
        const lines = findLines(root);

        lines.forEach((one, i) => {
            for (const other of lines.slice(i + 1)) {
                if (other.box.top >= one.box.bottom) {
                    break;
                }
                // The same text twice is an effect, such as a shadow
                if (one.text === other.text || !isOverlap(shared(one.box, other.box))) {
                    continue;
                }

                const box = shared(shownPart(one), shownPart(other));
                const bothShow = isOverlap(box) && isPlain(one.el) && isPlain(other.el);
                if (bothShow && !isCovered(one.el, other.el, box)) {
                    const pair = [one.text, other.text].sort();
                    overlaps.set(JSON.stringify(pair), pair);
                }
            }
        });
        return [...overlaps.values()];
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

    // Columns

    // In pixels, or 0 for a condition that is not about a least width
    const leastWidth = (condition) => {
        const found = /(?:min-width:|width\\s*>=?)\\s*([\\d.]+)(px|r?em)/.exec(condition);
        if (!found) {
            return 0;
        }
        return Number(found[1]) * (found[2] === "px" ? 1 : 16);
    };

    const setsColumns = ({ flexDirection, gridTemplateColumns }) => {
        return flexDirection.startsWith("row") || !["", "none"].includes(gridTemplateColumns);
    };

    // Style rules that would make columns if the window were wider
    const findWaitingRules = () => {
        const waiting = [];

        const visit = (rules, parent, width) => {
            for (const rule of rules) {
                if (rule instanceof CSSContainerRule) {
                    continue;
                }

                let selector = parent;
                if (rule.selectorText) {
                    selector = rule.selectorText.replaceAll("&", ":is(" + parent + ")");
                }

                let waitsFor = width;
                if (rule instanceof CSSMediaRule && !matchMedia(rule.conditionText).matches) {
                    waitsFor = Math.max(width, leastWidth(rule.conditionText));
                }

                if (rule.style && selector && waitsFor > innerWidth && setsColumns(rule.style)) {
                    waiting.push({ selector, style: rule.style, waitsFor });
                }
                if (rule.cssRules) {
                    visit(rule.cssRules, selector, waitsFor);
                }
            }
        };

        for (const sheet of document.styleSheets) {
            visit(sheet.cssRules, "", 0);
        }
        return waiting;
    };

    const isStacked = (boxes) => {
        return boxes.length > 1 && boxes.every((box, i) => i === 0 || box.top >= boxes[i - 1].bottom - 1);
    };

    const columnsIn = (style, children) => {
        if (style.flexDirection.startsWith("row")) {
            return children;
        }

        const repeated = /repeat\\((\\d+)/.exec(style.gridTemplateColumns);
        return Math.min(children, repeated ? Number(repeated[1]) : 2);
    };

    const matching = (root, selector) => {
        try {
            return root.querySelectorAll(selector);
        } catch {
            return []; // Some selectors only work in a stylesheet
        }
    };

    const findStacked = (root) => {
        const stacked = [];
        for (const { selector, style, waitsFor } of findWaitingRules()) {
            for (const el of matching(root, selector)) {
                const boxes = [...el.children]
                    .map((child) => child.getBoundingClientRect())
                    .filter((box) => box.width > 0 && box.height > 0);

                const columns = columnsIn(style, boxes.length);
                const fits = columns > 1 && columns * ${MIN_COLUMN_WIDTH} <= el.clientWidth;
                if (fits && isStacked(boxes)) {
                    stacked.push({ name: (el.getAttribute("class") ?? selector).slice(0, 80), waitsFor });
                }
            }
        }
        return stacked;
    };

    // Clicks

    const CONTROLS = [
        "button, a, summary, label, select, input:not([type=hidden])",
        "[role=button], [role=link], [role=tab], [role=switch], [role=checkbox], [role=radio], [role=menuitem], [role=option]",
    ].join(", ");

    const plain = (text) => (text ?? "").replace(/\\s+/g, " ").trim();

    // By what people see or hear of it
    const namesOf = (el) => {
        const written = el.matches("input") ? [el.placeholder, el.type === "button" ? el.value : ""] : [el.innerText];
        return [el.getAttribute("aria-label"), ...written, el.title].map(plain).filter(Boolean);
    };

    const isShown = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";

    const click = (name) => {
        const root = document.getElementById("root");
        const wanted = plain(name).toLowerCase();
        const isNamed = (el) => namesOf(el).some((own) => own.toLowerCase() === wanted);

        const controls = [...root.querySelectorAll(CONTROLS)].filter(isShown);
        let found = controls.filter(isNamed);
        if (found.length === 0) {
            // Anything can be made to react to a click. The innermost one passes it on
            found = [...root.querySelectorAll("*")].filter((el) => {
                return isShown(el) && isNamed(el) && ![...el.children].some(isNamed);
            });
        }
        if (found.length === 0) {
            const names = [...new Set(controls.map((el) => namesOf(el)[0]).filter(Boolean))];
            return { problem: "Nothing shown has this name.", names: names.slice(0, 30) };
        }

        const [el] = found;
        // The name can be that of a part of a button, and a label stands for its input
        const control = el.closest(CONTROLS);
        if ((control?.control ?? control)?.matches(":disabled")) {
            return { problem: "It is disabled." };
        }
        el.click();
        return { count: found.length };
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
            height: Math.ceil(root.getBoundingClientRect().height),
            wide: document.documentElement.scrollWidth > innerWidth + 1,
            missingCharts: count(".recharts-responsive-container") - count(".recharts-surface"),
            stacked: findStacked(root),
            overlaps: findOverlaps(root),
        };
    };

    addEventListener("message", (event) => {
        if (event.data && event.data.type === "wyco:probe") {
            const { id, clickOn } = event.data;
            const result = clickOn === undefined ? measure() : click(clickOn);
            event.source.postMessage({ type: "wyco:probed", id, result }, "*");
        }
    });
})();`;

/**
 * Runs in the hosting page, in place of the shell: the same sandbox and message channel, but
 * every answer comes from the made-up `data`.
 */
export const HOST = `(({ doc, bundle, props, data, width, title, barStyle, timeline }) => {
    // Only for pictures. As high as that of the shell, which also has what the app can reach in it
    const bar = document.createElement("header");
    bar.style.cssText = "box-sizing:border-box;display:flex;align-items:center;height:45px;padding:0 14px;" +
        "font:650 15px system-ui,sans-serif;" + barStyle;
    bar.style.width = width + "px";
    const tools = document.createElement("span");
    tools.style.cssText = "margin-left:auto;font-weight:400;letter-spacing:10px;opacity:.7";
    tools.textContent = "↔⤢×";
    bar.append(title, tools);

    const iframe = document.createElement("iframe");
    iframe.sandbox = "allow-scripts";
    iframe.style.cssText = "display:block;height:800px;border:0";
    iframe.style.width = width + "px";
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
    const calls = [];
    const cancelled = new Set();
    const timesCalled = {};
    let received = 0;

    // Only with a clock in the frame: how far it is in milliseconds, and what arrives later
    let now = 0;
    let waiting = [];

    const answer = (request) => {
        const id = request.capability_id;
        calls.push({ id, input: request.input });

        const send = (message, delay) => {
            if (timeline) {
                waiting.push({ at: now + delay, data: { req_id: request.req_id, ...message } });
                return;
            }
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

        const planned = timeline?.[id];
        if (planned) {
            // What was sent before is known at once, as with a source that runs already
            const last = planned.findLast(({ at }) => at <= now);
            if (last) {
                sendValue(last.value, 1);
            }
            for (const { at, value } of planned) {
                if (at > now) {
                    sendValue(value, at - now);
                }
            }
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
        received++;
        if (request.type === "cancel") {
            cancelled.add(request.req_id);
        } else if (request.type === "invoke") {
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
    document.body.append(bar, iframe);

    // A second load means the view tried to leave, which ends it here and in the shell
    const left = loaded.then(nextLoad).then(() => ({ left: true }));

    // Controls for the daemon

    let probes = 0;

    const probe = (request) => new Promise((resolve) => {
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
            resolve({ ...event.data.result, calls });
        });

        iframe.contentWindow.postMessage({ type: "wyco:probe", id, ...request }, "*");
    });

    const replyTo = (id) => new Promise((resolve) => {
        addEventListener("message", function onReply({ source, data }) {
            if (source === iframe.contentWindow && data?.type === "wyco:advanced" && data.id === id) {
                removeEventListener("message", onReply);
                resolve(data);
            }
        });
    });

    /** Lets time pass in the frame, in short steps so that what the view asks for is answered in time. */
    const advance = async (to) => {
        while (now < to) {
            const until = Math.min(to, now + ${STEP_MS});
            const isDue = ({ at, data }) => at <= until && !cancelled.has(data.req_id);
            const messages = waiting.filter(isDue).sort((one, other) => one.at - other.at);
            waiting = waiting.filter(({ at }) => at > until);

            const id = ++probes;
            const reply = replyTo(id);
            iframe.contentWindow.postMessage({ type: "wyco:advance", id, to: until, messages }, "*");
            const { sent } = await reply;
            now = until;
            // Its requests take another way, and can come after the reply
            while (received < sent) {
                await new Promise((resolve) => setTimeout(resolve));
            }
        }
        return {};
    };

    globalThis.wycoCheck = {
        advance: (to) => Promise.race([left, advance(to)]),
        setProps: (next) => {
            iframe.contentWindow.postMessage({ type: "wyco:props", props: next }, "*");
        },
        setWidth: (next) => {
            iframe.style.width = next + "px";
        },
        measure: () => Promise.race([left, probe()]),
        click: (clickOn) => Promise.race([left, probe({ clickOn })]),
        placeOfBar: () => bar.getBoundingClientRect().toJSON(),
    };

    return loaded;
})`;

/** As in the shell, the view cannot navigate its own frame. */
export const HOST_PAGE = `<!doctype html><meta http-equiv="Content-Security-Policy" content="frame-src 'none'"><body></body>`;
