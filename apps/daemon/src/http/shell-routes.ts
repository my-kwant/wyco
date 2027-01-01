import crypto from "node:crypto";
import { setCookie } from "hono/cookie";
import { streamSSE } from "hono/streaming";
import { auditTime, map, merge, mergeMap } from "rxjs";
import { z } from "zod";
import { AgentChoiceSchema } from "../gate/agent-permissions.js";
import { USER } from "../gate/audit.js";
import { HandoverSchema } from "../gate/control.js";
import { PrioritySchema } from "../gate/device-choices.js";
import type { InputAppliedEvent } from "../gate/gate.js";
import { inWords } from "../problems.js";
import { SHELL_COOKIE, SHELL_SESSION_TTL_MS } from "./auth.js";
import { newRoutes, type DaemonRoutes, type OpenedUnit, type RouteContext } from "./context.js";

/** For how long something is to last. Null for until the user ends it. */
const DurationBodySchema = z.object({ minutes: z.number().int().positive().max(24 * 60).nullable() }).strict();
const endOf = (minutes: number | null) => (minutes === null ? null : Date.now() + minutes * 60_000);

const AnswerBodySchema = z.object({ id: z.string().min(1), handover: HandoverSchema }).strict();
const ChooseBodySchema = z.object({ ids: z.array(z.string().min(1)).min(1), choice: AgentChoiceSchema }).strict();
const ReturnBodySchema = z.object({ id: z.string().min(1) }).strict();

/** Signing the shell in, and what it shows beside the units. */
export function shellRoutes({ gate, auth, supervisor, opened$, pages, sources }: RouteContext): DaemonRoutes {
    const routes = newRoutes();

    /** Something about the units changed. Close changes are joined: the shell reloads its list. */
    const unitChanges$ = merge(
        gate.slots$.pipe(
            mergeMap((slot) => merge(slot.active$, slot.pausedBy$, slot.waiting$)),
            map(() => undefined),
        ),
        supervisor.programChanges$.pipe(map(() => undefined)),
        gate.calls.blocked.added$,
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

    /** What only one app at a time may change, which apps use it, and which ones the user is asked about. */
    routes.get("/devices", (c) => c.json({ devices: gate.registry.devices().map((device) => device.status()) }));

    routes.use("/devices/:source/*", async (c, next) => {
        const source = c.req.param("source");
        return deviceOf(source) ? next() : c.json({ error: `There is no device of "${source}"` }, 404);
    });
    const deviceOf = (source: string) => gate.registry.devices().find((device) => device.source === source);
    const record = (action: string, source: string, details?: Record<string, unknown>) =>
        gate.audit.record({ ...USER, purpose: "", action: `${action}:${source}`, outcome: "granted", details });

    /** Keeps all apps from changing a device. */
    routes.post("/devices/:source/lock", async (c) => {
        const parsed = DurationBodySchema.safeParse(await c.req.json());
        if (!parsed.success) {
            return c.json({ error: inWords(parsed.error) }, 400);
        }
        const source = c.req.param("source");
        record("lock_device", source);
        deviceOf(source)!.lock(endOf(parsed.data.minutes));
        return c.json({ ok: true });
    });

    /** Lets the app have it that wants it. */
    routes.post("/devices/:source/unlock", (c) => {
        const source = c.req.param("source");
        record("unlock_device", source);
        deviceOf(source)!.unlock();
        return c.json({ ok: true });
    });

    /** Whether an app gets a device that another one has. */
    routes.post("/devices/:source/answer", async (c) => {
        const parsed = AnswerBodySchema.safeParse(await c.req.json());
        if (!parsed.success) {
            return c.json({ error: inWords(parsed.error) }, 400);
        }
        const source = c.req.param("source");
        const { id, handover } = parsed.data;
        const device = deviceOf(source)!;
        const { stack, asking } = device.status();
        const question = asking.find((other) => other.id === id);
        if (!question || !device.answer(id, handover)) {
            return c.json({ error: "It doesn't need an answer any more" }, 409);
        }
        record("hand_over_device", source, { unit_id: question.unit_id, over: stack[0]?.unit_id ?? null, handover });
        return c.json({ ok: true });
    });

    /** Drops the apps above another one, which goes on. */
    routes.post("/devices/:source/return", async (c) => {
        const parsed = ReturnBodySchema.safeParse(await c.req.json());
        if (!parsed.success) {
            return c.json({ error: inWords(parsed.error) }, 400);
        }
        const source = c.req.param("source");
        const device = deviceOf(source)!;
        const { stack } = device.status();
        const place = stack.findIndex(({ id }) => id === parsed.data.id);
        if (place < 0 || !device.returnTo(parsed.data.id)) {
            return c.json({ error: "That app isn't waiting any more" }, 409);
        }
        const dropped = stack.slice(0, place).map((app) => app.unit_id);
        record("return_device", source, { unit_id: stack[place]!.unit_id, dropped });
        return c.json({ ok: true });
    });

    /** Drops all apps. */
    routes.post("/devices/:source/clear", (c) => {
        const source = c.req.param("source");
        const device = deviceOf(source)!;
        const dropped = device.status().stack.map((app) => app.unit_id);
        if (!device.clear()) {
            return c.json({ error: "No app is using it any more" }, 409);
        }
        record("clear_device", source, { dropped });
        return c.json({ ok: true });
    });

    /** Takes back that one app may always interrupt another one. */
    routes.post("/devices/:source/drop-priority", async (c) => {
        const parsed = PrioritySchema.safeParse(await c.req.json());
        if (!parsed.success) {
            return c.json({ error: inWords(parsed.error) }, 400);
        }
        const source = c.req.param("source");
        record("drop_device_priority", source, parsed.data);
        deviceOf(source)!.dropPriority(parsed.data);
        return c.json({ ok: true });
    });

    /** What agents may do without asking, and what the user keeps them from in `wyco.yaml`. */
    routes.get("/agents", (c) =>
        c.json({ actions: gate.agents.list(), denied: gate.registry.deniedToAgents() }),
    );

    /** Takes over what the user chose for one action, or for several at once. */
    routes.post("/agents/choose", async (c) => {
        const parsed = ChooseBodySchema.safeParse(await c.req.json());
        if (!parsed.success) {
            return c.json({ error: inWords(parsed.error) }, 400);
        }
        const { ids, choice } = parsed.data;
        const impossible = gate.agents.choose(ids, choice);
        if (impossible.length > 0) {
            return c.json({ error: `That can't be chosen any more for ${impossible.join(", ")}` }, 409);
        }
        for (const id of ids) {
            gate.audit.record({ ...USER, purpose: "", action: `agents:${id}`, outcome: "granted", details: { choice } });
        }
        return c.json({ ok: true });
    });

    /** Configured sources, including those that failed to start and why. */
    routes.get("/sources", (c) => c.json({ sources: sources() }));

    /** Trusted-path `/view/json` inspector endpoint (populated by `channel: "view_only"` calls). */
    routes.get("/view/json", (c) => c.json({ entries: gate.calls.listViewJson() }));

    /**
     * What an open page of the shell hears without asking, including the streams that its views follow. It
     * gives itself an ID, except for one from before an update, which only has to hear that it is outdated.
     */
    routes.get("/events/sse", (c) =>
        streamSSE(c, async (sse) => {
            const { open, send } = pages.connect(c.req.query("page") ?? crypto.randomUUID(), (event, data) => {
                void sse.writeSSE({ event, data: JSON.stringify(data) });
            });
            const sendInput = ({ unit_id, input, open: isOpened }: InputAppliedEvent) => {
                send("unit_input", { unit_id, input });
                if (isOpened && gate.getUnit(unit_id)?.active) {
                    send("open_unit", { unit_id, input });
                }
            };

            open.add(gate.inbox.added$.subscribe((message) => send("notify", message)));
            open.add(gate.calls.onViewJson((entry) => send("view_json", entry)));
            open.add(gate.onInputApplied(sendInput));
            open.add(opened$.subscribe((unit: OpenedUnit) => send("open_unit", unit)));
            // Only nudges: the shell fetches the details from /requests and /units
            open.add(gate.approvals.onChange(() => send("requests", {})));
            open.add(gate.agents.changes$.subscribe(() => send("agents", {})));
            open.add(unitChanges$.subscribe(() => send("units", {})));
            open.add(gate.registry.changes$.subscribe(() => send("catalogue", {})));
            const deviceChanges$ = merge(...gate.registry.devices().map((device) => device.changes$));
            open.add(deviceChanges$.pipe(auditTime(50)).subscribe(() => send("devices", {})));

            await new Promise<void>((resolve) => {
                open.add(resolve);
                sse.onAbort(() => open.unsubscribe());
            });
        }),
    );

    routes.get("/audit", (c) => {
        const limit = Number(c.req.query("limit")) || undefined;
        return c.json({ records: gate.audit.list({ limit }) });
    });

    return routes;
}
