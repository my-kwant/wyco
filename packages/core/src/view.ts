import { stylesOf, type Look } from "./look.js";
import { MAX_AUTO_TILE_HEIGHT, NARROWEST_TILE_WIDTH, USUAL_TILE_WIDTHS } from "./shell.js";

/** Libraries a view may use besides React and RxJS. */
export type ViewLibrary = "recharts" | "tailwind";
export const VIEW_LIBRARIES: readonly ViewLibrary[] = ["recharts", "tailwind"];

/** Names of the colours a view can use: each is a CSS variable and, with Tailwind, a class. */
export const VIEW_COLORS = [
    "bg", "surface", "ink", "muted", "line", "accent", "accent-ink", "good", "warn", "bad",
    "series-1", "series-2", "series-3", "series-4", "series-5", "series-6",
] as const;

/** The class `grid` starts a new column whenever each can be this wide, in pixels. */
export const MIN_COLUMN_WIDTH = 170;

/** Classes defined by the base styles below. */
export const VIEW_CLASSES = [
    "row", "grid", "card", "big", "muted", "good", "warn", "bad", "quiet", "danger",
] as const;

/**
 * How to write a view, for agents, one rule in each entry. Describes the base styles and libraries
 * in this file, and the tile that the shell shows a view in.
 */
export function viewGuide(libraries: readonly ViewLibrary[] = VIEW_LIBRARIES): string[] {
    const rules = [
        "Write `export default function View(props: Input)` in React 19, or without props if the unit has no input. Import only from react, rxjs, the @wyco modules in the declarations, and the libraries named here. A view cannot reach the network, load images or fonts from the web, or use localStorage.",
        "Capabilities that read, and other units, return an Observable, which makes the call when it is subscribed to. Subscribe in useEffect and unsubscribe in its cleanup. Actions return a Promise: call them from a click.",
        "wyco asks the user to confirm a call by itself, above the view, so do not build your own confirmation. Disable the button until the Promise settles. It rejects if the user declines or the call fails.",
        `The view is one tile among others. It is usually ${USUAL_TILE_WIDTHS.from} to ${USUAL_TILE_WIDTHS.to}px wide, and has to work from ${NARROWEST_TILE_WIDTH}px up to the whole window. It grows with its content up to ${MAX_AUTO_TILE_HEIGHT}px high and then scrolls, so put what matters most at the top.`,
        "The title bar above the view shows the unit's name, what it can reach, and buttons to resize, maximize and close. Do not repeat them, and add a header of your own only if the user wants one. wyco draws it in the colors of `look` in the manifest, and a picture from wyco.try_unit shows it too, so that you see the whole tile.",
        `Let the number of columns follow the width: the class grid alone makes as many columns of at least ${MIN_COLUMN_WIDTH}px as fit. Do not add a fixed number of columns to it.`,
        "Do not set a page background, a min-height, or a height that depends on the window. If the view should have a background of its own, put it into `look` of the manifest: then the title bar has it too, and --bg, --surface, --ink, --muted, --line, --accent and --accent-ink follow from it. To change it later, plan the unit again with another `look`.",
        "The view has 18px of space around it, unless `look` says edge_to_edge. Then give what needs space a padding of its own.",
        "Views already have base styles that follow the user's light or dark setting, so write plain HTML elements and few inline styles. Classes: row, grid, card, big (large number), muted, good, warn, bad; on buttons: quiet, danger.",
        `Colours are CSS variables: ${VIEW_COLORS.map((c) => `--${c}`).join(", ")}. Use only these, so the view is readable in light and dark.`,
        "Forms cannot be submitted in the sandbox: use onClick and onKeyDown.",
        "<audio> and <video> cannot load anything. To play sound, get the file from a capability, create an AudioContext in a click, and use decodeAudioData and an AudioBufferSourceNode.",
        "The props are the unit's input. They can arrive or change after the view opens, so handle missing ones, and do not copy them into useState.",
    ];
    if (libraries.includes("tailwind")) {
        rules.push(
            "For layout, spacing and type beyond those classes, use Tailwind in className instead of inline styles, such as className=\"flex justify-between gap-2 mb-3\". Its colours are only the names above, such as bg-surface, text-muted, border-line, text-good; there is no slate, gray, blue or white, and dark: is not needed.",
            "sm:, md: and lg: go by the width of the tile, not of the screen. Most tiles are narrower than sm: (640px), so a layout must not depend on them. For wider columns, such as charts side by side, use className=\"grid grid-cols-[repeat(auto-fit,minmax(240px,1fr))]\".",
            "Headings have a margin above them, and a label puts its text and its control side by side. Add m-0 to a heading inside a row, and flex-col items-start to a label that should be above its control.",
        );
    }
    if (libraries.includes("recharts")) {
        rules.push(
            'Draw charts with "recharts" (LineChart, BarChart, AreaChart, PieChart). Wrap each in <ResponsiveContainer width="100%" height={220}> and colour series with var(--series-1) to var(--series-6). Axes, grid and tooltip are already styled.',
        );
    }
    return rules;
}

/**
 * Base styles for every sandboxed view. Views get a consistent look from plain HTML elements,
 * and follow the system's light or dark setting. `viewGuide` above tells agents about them.
 * They sit in a cascade layer below Tailwind's utilities, so a utility class always wins.
 * The chart rules replace only Recharts' default greys, so a colour set by the view still wins.
 */
const VIEW_CSS = `
@layer theme,base,utilities;
@layer base{
:root{color-scheme:light dark;
--bg:light-dark(#fff,#1e1e1f);--surface:light-dark(#f3f3f2,#29292b);--ink:light-dark(#161616,#efefee);
--muted:light-dark(#5f5f62,#a5a5a8);--line:light-dark(#dcdcda,#3b3b3e);--accent:light-dark(#2447c5,#9db2ff);
--accent-ink:light-dark(#fff,#10163a);--good:light-dark(#1c7344,#7fd6a3);--warn:light-dark(#99580a,#f0b465);--bad:light-dark(#b3261e,#ff9d94);
--series-1:light-dark(#2447c5,#338ced);--series-2:light-dark(#d9560f,#e76624);--series-3:light-dark(#009478,#00a888);
--series-4:light-dark(#b07c00,#d28e05);--series-5:light-dark(#d9508c,#e24d8b);--series-6:light-dark(#00780f,#0aac23)}
*,*::before,*::after{box-sizing:border-box;border-color:var(--line)}
html{background:var(--bg)}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;font-variant-numeric:tabular-nums}
#root{padding:18px;overflow-wrap:break-word}
#root>*>:first-child,.card>:first-child{margin-top:0}#root>*>:last-child,.card>:last-child{margin-bottom:0}
h1{font-size:22px;line-height:1.2;margin:0 0 12px}h2{font-size:17px;line-height:1.3;margin:22px 0 8px}h3{font-size:15px;margin:16px 0 6px}
p{margin:0 0 12px}a{color:var(--accent)}
button{font:inherit;font-weight:550;min-height:36px;padding:0 14px;border:0;border-radius:8px;background:var(--accent);color:var(--accent-ink);cursor:pointer}
button.quiet{background:var(--surface);color:var(--ink)}button.danger{background:transparent;color:var(--bad);box-shadow:inset 0 0 0 1px currentColor}
button:disabled{opacity:.5;cursor:default}
input,select,textarea{font:inherit;color:inherit;background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:6px 10px;min-height:36px;max-width:100%}
input[type=checkbox],input[type=radio],input[type=range]{accent-color:var(--accent);min-height:0;padding:0}
label{display:inline-flex;align-items:center;gap:8px}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
table{width:100%;border-collapse:collapse;margin:0 0 12px}th{text-align:start;font-weight:500;color:var(--muted)}th,td{padding:7px 12px 7px 0;border-bottom:1px solid var(--line);vertical-align:top}
meter,progress{width:100%;height:8px}
progress{appearance:none;border:0;border-radius:4px;overflow:hidden;background:var(--line)}
progress::-webkit-progress-bar{background:var(--line)}progress::-webkit-progress-value{background:var(--accent)}progress::-moz-progress-bar{background:var(--accent)}
pre{background:var(--surface);border-radius:8px;padding:12px;overflow-x:auto;font-size:13px}
ul,ol{padding-inline-start:20px;margin:0 0 12px}
.row{display:flex;flex-wrap:wrap;gap:10px;align-items:center}.grid{display:grid;gap:14px;grid-template-columns:repeat(auto-fit,minmax(${MIN_COLUMN_WIDTH}px,1fr))}
.card{background:var(--surface);border-radius:10px;padding:14px}
.big{font-size:32px;line-height:1.1;font-weight:600;letter-spacing:-.02em}
.muted{color:var(--muted)}.good{color:var(--good)}.warn{color:var(--warn)}.bad{color:var(--bad)}
.recharts-text{font-size:12px}
.recharts-wrapper [fill="#666"],.recharts-wrapper [fill="#808080"]{fill:var(--muted)!important}
.recharts-wrapper [stroke="#666"],.recharts-wrapper [stroke="#ccc"]{stroke:var(--line)!important}
.recharts-rectangle.recharts-tooltip-cursor{fill:var(--surface)!important}
.recharts-default-tooltip{background:var(--bg)!important;border-color:var(--line)!important;border-radius:8px}
.recharts-default-legend{color:var(--muted)}
@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
}
`;

/** Replaces some of the base styles. Later in the same layer, so that they win. */
function cssFor(look: Look): string {
    const styles = stylesOf(look);
    const variables = Object.entries(styles?.variables ?? {}).map(([name, value]) => `--${name}:${value};`);
    const root = styles ? `:root{color-scheme:${styles.scheme};${variables.join("")}}` : "";
    return `@layer base{${root}${look.edge_to_edge ? "#root{padding:0}" : ""}}`;
}

/**
 * Strict-CSP iframe bootstrap document, with the look of the view.
 * - sandbox="allow-scripts" (opaque null origin; NO allow-same-origin/allow-popups/allow-top-navigation)
 * - The shell page's own `frame-src 'none'` stops the view navigating its frame to a URL.
 * - CSP default-src 'none' blocks fetch, WebSocket, <img>, <link>, CSS url(), and <form> egress.
 * - No policy stops WebRTC, `preconnect` or DNS lookups. Only the browser can: `noNetwork` in the daemon.
 * - Dedicated MessageChannel port transferred from Trusted Shell tells for certain which view a call comes from.
 */
export const viewDocument = (look: Look = {}): string => `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy"
        content="default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; img-src data: blob:; form-action 'none';" />
  <style>${VIEW_CSS}${cssFor(look)}</style>
</head>
<body>
  <div id="root"></div>
  <script>
    // Tells the shell whether the user went here, so that no view can take the keyboard, and whether
    // they pressed something, but not which key. Runs before the view's code, which can't reach this
    // port or make an event that is trusted.
    function reportUser(port) {
      const report = port.postMessage.bind(port);
      const now = performance.now.bind(performance);
      const { apply } = Reflect;
      const time = Object.getOwnPropertyDescriptor(Event.prototype, "timeStamp").get;
      for (const type of ["pointerdown", "pointerup", "keydown", "focus", "blur"]) {
        window.addEventListener(type, (event) => {
          if (event.isTrusted) {
            report({ type, late: now() - apply(time, event, []) });
          }
        }, true);
      }
      // The shell gave the focus back to this view, but not to the field that had it
      let field = null;
      const refocus = () => field?.focus();
      window.addEventListener("pointerdown", () => { field = null; }, true);
      window.addEventListener("focusin", (event) => { field = event.target; }, true);
      port.onmessage = () => {
        if (document.hasFocus()) {
          refocus();
        }
        // The message can be faster than the focus
        window.addEventListener("focus", () => setTimeout(refocus), { once: true });
      };
    }
    window.addEventListener("message", function init(ev) {
      if (ev.data && ev.data.type === "wyco:init" && ev.ports && ev.ports[0]) {
        window.removeEventListener("message", init);
        const port = globalThis.__wycoPort = ev.ports[0];
        globalThis.__wycoProps = ev.data.props ?? {};
        if (ev.ports[1]) {
          reportUser(ev.ports[1]);
        }
        const root = document.getElementById("root");
        new ResizeObserver(() =>
          port.postMessage({ type: "wyco:size", height: Math.ceil(root.getBoundingClientRect().height) })
        ).observe(root);
        // Says that something was entered, never what, so an update does not discard it
        window.addEventListener("input", function onInput(input) {
          if (input.isTrusted) {
            window.removeEventListener("input", onInput, true);
            port.postMessage({ type: "wyco:input" });
          }
        }, true);
        const blob = new Blob([ev.data.bundle], { type: "text/javascript" });
        const script = document.createElement("script");
        script.type = "module";
        script.src = URL.createObjectURL(blob);
        document.body.appendChild(script);
      }
    });
  </script>
</body>
</html>`;
