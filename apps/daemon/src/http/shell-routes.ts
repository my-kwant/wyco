import { setCookie } from "hono/cookie";
import { streamSSE } from "hono/streaming";
import { auditTime, map, merge, mergeMap } from "rxjs";
import type { InputAppliedEvent } from "../gate/gate.js";
import { SHELL_COOKIE, SHELL_SESSION_TTL_MS } from "./auth.js";
import { newRoutes, type DaemonRoutes, type OpenedUnit, type RouteContext } from "./context.js";

/** Signing the shell in, and what it shows beside the units. */
export function shellRoutes({ gate, auth, supervisor, opened$, sources }: RouteContext): DaemonRoutes {
    const routes = newRoutes();

    /** Something about the units changed. Close changes are joined: the shell reloads its list. */
    const unitChanges$ = merge(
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

    /** What units told the user since the daemon started, oldest first. */
    routes.get("/notifications", (c) => c.json({ notifications: gate.inbox.list() }));

    /** Configured sources, including those that failed to start and why. */
    routes.get("/sources", (c) => c.json({ sources: sources() }));

    /** Trusted-path `/view/json` inspector endpoint (populated by `channel: "view_only"` calls). */
    routes.get("/view/json", (c) => c.json({ entries: gate.calls.listViewJson() }));

    /** Trusted Shell live event bus (notifications, /view/json updates, open_unit). */
    routes.get("/events/sse", (c) =>
        streamSSE(c, async (sse) => {
            const send = (event: string, data: object) => {
                void sse.writeSSE({ event, data: JSON.stringify(data) });
            };
            const sendInput = ({ unit_id, input, open }: InputAppliedEvent) => {
                send("unit_input", { unit_id, input });
                if (open && gate.getUnit(unit_id)?.active) {
                    send("open_unit", { unit_id, input });
                }
            };

            const messages = gate.inbox.added$.subscribe((message) => send("notify", message));
            const unsubViewJson = gate.calls.onViewJson((entry) => send("view_json", entry));
            const unsubInput = gate.onInputApplied(sendInput);
            const opened = opened$.subscribe((unit: OpenedUnit) => send("open_unit", unit));
            // Only nudges: the shell fetches the details from /requests and /units
            const unsubRequests = gate.approvals.onChange(() => send("requests", {}));
            const changes = unitChanges$.subscribe(() => send("units", {}));
            const sourceChanges = gate.registry.changes$.subscribe(() => send("catalogue", {}));

            await new Promise<void>((resolve) => {
                sse.onAbort(() => {
                    messages.unsubscribe();
                    unsubViewJson();
                    unsubInput();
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
