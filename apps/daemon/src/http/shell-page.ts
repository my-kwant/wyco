import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { newRoutes, type DaemonRoutes } from "./context.js";

/**
 * Sent with the shell page. `frame-src` also governs where a generated view may navigate its own
 * frame, which the view's own CSP does not. Keep script/style directives out of this policy: the
 * `srcdoc` iframe inherits it.
 */
const SHELL_CSP = "frame-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

const MIME_TYPES: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".json": "application/json; charset=utf-8",
    ".png": "image/png",
    ".ico": "image/x-icon",
};

/** Where the built shell is, or null if it was never built. */
export function resolveWebUiDistDir(): string | null {
    const candidates = [
        process.env.WYCO_WEB_UI_DIST,
        path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../web-ui/dist"),
    ].filter((p): p is string => Boolean(p));

    for (const dir of candidates) {
        if (fs.existsSync(path.join(dir, "index.html"))) {
            return dir;
        }
    }
    return null;
}

/** Serves the built Trusted Shell, so that one command starts the daemon and its page. */
export function shellPage(): DaemonRoutes {
    const routes = newRoutes();
    const webUiDistDir = resolveWebUiDistDir();
    if (!webUiDistDir) {
        return routes;
    }

    routes.get("/", (c) => {
        const html = fs.readFileSync(path.join(webUiDistDir, "index.html"), "utf8");
        return c.html(html, 200, {
            "Content-Security-Policy": SHELL_CSP,
            "Referrer-Policy": "no-referrer",
        });
    });

    routes.get("/assets/*", (c) => {
        const rel = c.req.path.replace(/^\/+/, "");
        const fullPath = path.resolve(webUiDistDir, rel);
        if (!fullPath.startsWith(webUiDistDir) || !fs.existsSync(fullPath)) {
            return c.notFound();
        }
        const ext = path.extname(fullPath);
        const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
        return c.body(fs.readFileSync(fullPath), 200, { "Content-Type": contentType });
    });

    return routes;
}
