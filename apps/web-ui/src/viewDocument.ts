/**
 * Base styles for every sandboxed view. Views get a consistent look from plain HTML elements,
 * and follow the system's light or dark setting. Agents are told about these in the MCP
 * server's `wyco.submit_source` description; keep the two in step.
 */
const VIEW_CSS = `
:root{color-scheme:light dark;
--bg:light-dark(#fff,#1e1e1f);--surface:light-dark(#f3f3f2,#29292b);--ink:light-dark(#161616,#efefee);
--muted:light-dark(#5f5f62,#a5a5a8);--line:light-dark(#dcdcda,#3b3b3e);--accent:light-dark(#2447c5,#9db2ff);
--accent-ink:light-dark(#fff,#10163a);--good:light-dark(#1c7344,#7fd6a3);--warn:light-dark(#99580a,#f0b465);--bad:light-dark(#b3261e,#ff9d94)}
*,*::before,*::after{box-sizing:border-box}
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
meter,progress{width:100%;height:8px;accent-color:var(--accent)}
pre{background:var(--surface);border-radius:8px;padding:12px;overflow-x:auto;font-size:13px}
ul,ol{padding-inline-start:20px;margin:0 0 12px}
.row{display:flex;flex-wrap:wrap;gap:10px;align-items:center}.grid{display:grid;gap:14px;grid-template-columns:repeat(auto-fit,minmax(170px,1fr))}
.card{background:var(--surface);border-radius:10px;padding:14px}
.big{font-size:32px;line-height:1.1;font-weight:600;letter-spacing:-.02em}
.muted{color:var(--muted)}.good{color:var(--good)}.warn{color:var(--warn)}.bad{color:var(--bad)}
@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
`;

/**
 * Strict-CSP iframe bootstrap document.
 * - sandbox="allow-scripts" (opaque null origin; NO allow-same-origin/allow-popups/allow-top-navigation)
 * - The shell page's own `frame-src 'none'` stops the view navigating its frame to a URL.
 * - CSP default-src 'none' blocks fetch, WebSocket, <img>, <link>, CSS url(), and <form> egress.
 * - Dedicated MessageChannel port transferred from Trusted Shell gives unforgeable app_id attribution.
 */
export const VIEW_SRCDOC = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy"
        content="default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; img-src data: blob:; form-action 'none';" />
  <style>${VIEW_CSS}</style>
</head>
<body>
  <div id="root"></div>
  <script>
    window.addEventListener("message", function init(ev) {
      if (ev.data && ev.data.type === "wyco:init" && ev.ports && ev.ports[0]) {
        window.removeEventListener("message", init);
        const port = globalThis.__wycoPort = ev.ports[0];
        globalThis.__wycoProps = ev.data.props ?? {};
        const root = document.getElementById("root");
        new ResizeObserver(() =>
          port.postMessage({ type: "wyco:size", height: Math.ceil(root.getBoundingClientRect().height) })
        ).observe(root);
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
