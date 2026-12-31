import { bodyLimit } from "hono/body-limit";
import { getCookie } from "hono/cookie";
import { startWith, Subject } from "rxjs";
import { ProgramRunner } from "../units/programs.js";
import { SubmissionQueue } from "../units/submissions.js";
import { WorkerSupervisor } from "../units/supervisor.js";
import { WycoGate } from "../gate/gate.js";
import type { RenderChecker } from "../preview/render-check.js";
import type { SourceStatus } from "../sources/mcp-client.js";
import { answerError } from "./answers.js";
import { unitRoutes } from "./unit-routes.js";
import { DaemonAuth, SHELL_COOKIE, isAgentRoute, isPublicRoute, isTrustedOrigin } from "./auth.js";
import { callRoutes } from "./call-routes.js";
import { newRoutes, type DaemonRoutes, type OpenedUnit, type RouteContext } from "./context.js";
import { OpenPages } from "./pages.js";
import { shellPage } from "./shell-page.js";
import { shellRoutes } from "./shell-routes.js";

export interface DaemonAppOptions {
    /** Omitted in tests: random in-memory credentials, so routes are never open by default. */
    auth?: DaemonAuth;
    /** Extra browser origins, such as the Vite dev server. */
    devOrigins?: readonly string[];
    /** Status of configured capability sources, shown only in the shell. */
    sources?: () => SourceStatus[];
    /** Opens submitted views with made-up data, so agents learn whether they work. */
    renderChecker?: RenderChecker;
}

/** Everything the daemon answers over HTTP, behind one check of who is calling. */
export function createDaemonApp(
    gate = new WycoGate(),
    supervisor = new WorkerSupervisor(gate),
    opts: DaemonAppOptions = {},
): DaemonRoutes {
    const auth = opts.auth ?? new DaemonAuth();
    const context: RouteContext = {
        gate,
        auth,
        supervisor,
        programs: new ProgramRunner(gate, supervisor),
        submissions: new SubmissionQueue(gate, opts.renderChecker),
        pages: new OpenPages((sessionId) => gate.calls.endSession(sessionId)),
        opened$: new Subject<OpenedUnit>(),
        sources: opts.sources ?? (() => []),
    };

    // In the background. They wait for the user after that
    gate.registry.changes$.pipe(startWith(null)).subscribe(() => void context.submissions.renewAll());

    const app = newRoutes();
    app.onError(answerError);

    // No CORS headers are ever sent: the shell is same-origin and nothing else may read responses.
    app.use("*", async (c, next) => {
        const host = c.req.header("host") ?? new URL(c.req.url).host;
        if (!isTrustedOrigin(host, c.req.header("origin"), opts.devOrigins)) {
            return c.json({ code: "UNTRUSTED_ORIGIN", error: "Unexpected Host or Origin" }, 403);
        }
        const { method, path: pathname } = c.req;
        if (isPublicRoute(method, pathname)) {
            return next();
        }

        const role = auth.identify(c.req.header("authorization"), getCookie(c, SHELL_COOKIE));
        if (!role) {
            return c.json({ code: "UNAUTHENTICATED", error: "Credentials required" }, 401);
        }
        if (role === "agent" && !isAgentRoute(method, pathname)) {
            return c.json({ code: "SHELL_ONLY", error: "Only the Trusted Shell may do this" }, 403);
        }
        c.set("role", role);
        return next();
    });
    app.use("*", bodyLimit({ maxSize: 4 * 1024 * 1024 }));

    app.get("/health", (c) => c.json({ ok: true, service: "wyco-daemon" }));

    app.route("/", shellRoutes(context));
    app.route("/", unitRoutes(context));
    app.route("/", callRoutes(context));
    app.route("/", shellPage());
    return app;
}
