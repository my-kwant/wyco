import { setCookie } from "hono/cookie";
import { streamSSE } from "hono/streaming";
import { auditTime, map, merge, mergeMap } from "rxjs";
import type { PropsAppliedEvent } from "../gate/gate.js";
import { SHELL_COOKIE, SHELL_SESSION_TTL_MS } from "./auth.js";
import { newRoutes, type DaemonRoutes, type OpenedApp, type RouteContext } from "./context.js";

/** Signing the shell in, and what it shows beside the apps. */
export function shellRoutes({ gate, auth, supervisor, opened$, sources }: RouteContext): DaemonRoutes {
    const routes = newRoutes();

    /** Something about the apps changed. Close changes are joined: the shell reloads its list. */
    const appChanges$ = merge(
        gate.slots$.pipe(
            mergeMap((slot) => merge(slot.active$, slot.pausedBy$, slot.waiting$)),
            map(() => undefined),
        ),
        supervisor.programChanges$.pipe(map(() => undefined)),
    ).pipe(auditTime(50));

    /** Exchanges a one-time pairing code for the browser's shell session. */
    routes.post("/shell/pair", async (c) => {
        const body = (await c.req.json()) as { code?: unknown } | null;
        const token = typeof body?.code === "string" ? auth.redeemPairCode(body.code) : null;
        if (!token) {
            return c.json({ error: "Pairing link is invalid or expired" }, 401);
        }
        setCookie(c, SHELL_COOKIE, token, {
            httpOnly: true,
            sameSite: "Strict",
            path: "/",
            maxAge: SHELL_SESSION_TTL_MS / 1000,
        });
        return c.json({ ok: true });
    });

    routes.post("/shell/pair-code", (c) => c.json({ code: auth.createPairCode() }));

    /** Notifications from every program since the daemon started, oldest first. */
    routes.get("/notifications", (c) => c.json({ notifications: supervisor.getNotifications() }));

    /** Configured sources, including those that failed to start and why. */
    routes.get("/sources", (c) => c.json({ sources: sources() }));

    /** Trusted-path `/view/json` inspector endpoint (populated by `channel: "view_only"` calls). */
    routes.get("/view/json", (c) => c.json({ entries: gate.listViewJson() }));

    /** Trusted Shell live event bus (notifications, /view/json updates, open_app, app_props). */
    routes.get("/events/sse", (c) =>
        streamSSE(c, async (sse) => {
            const send = (event: string, data: object) => {
                void sse.writeSSE({ event, data: JSON.stringify(data) });
            };
            const sendProps = ({ app_id, props, open }: PropsAppliedEvent) => {
                send("app_props", { app_id, props });
                if (open && gate.getApp(app_id)?.active) {
                    send("open_app", { app_id, props });
                }
            };

            const unsubNotif = supervisor.onNotification((n) => send("notify", n));
            const unsubViewJson = gate.onViewJson((entry) => send("view_json", entry));
            const unsubProps = gate.onPropsApplied(sendProps);
            const opened = opened$.subscribe((app: OpenedApp) => send("open_app", app));
            // Only nudges: the shell fetches the details from /requests and /apps
            const unsubRequests = gate.approvals.onChange(() => send("requests", {}));
            const changes = appChanges$.subscribe(() => send("apps", {}));
            const sourceChanges = gate.registry.changes$.subscribe(() => send("catalogue", {}));

            await new Promise<void>((resolve) => {
                sse.onAbort(() => {
                    unsubNotif();
                    unsubViewJson();
                    unsubProps();
                    opened.unsubscribe();
                    unsubRequests();
                    changes.unsubscribe();
                    sourceChanges.unsubscribe();
                    resolve();
                });
            });
        }),
    );

    routes.get("/audit", (c) => {
        const limit = Number(c.req.query("limit")) || undefined;
        return c.json({ records: gate.audit.list({ limit }) });
    });

    return routes;
}
