import { ApprovalDecisionSchema, ApprovalStageSchema, CallerChannelSchema } from "@wyco/core";
import { catchError, concat, defer, map, of } from "rxjs";
import { z } from "zod";
import { SESSION_ENDED, UnitCallError, type UnitCallParams } from "../gate/calls.js";
import { inWords } from "../problems.js";
import { callStatus } from "./answers.js";
import { newRoutes, type DaemonRoutes, type RouteContext } from "./context.js";

const AgentInvokeBodySchema = z.object({
    /** Self-reported label for the audit log only. */
    session_id: z.string().min(1).max(200).optional(),
    capability_id: z.string().min(1),
    tier: z.string().min(1).optional(),
    channel: CallerChannelSchema.default("agent"),
    input: z.unknown().default({}),
    purpose: z.string().default(""),
});

const PressSchema = z.object({ number: z.number().int().positive(), ms_ago: z.number().nonnegative() });

const UnitInvokeBodySchema = z.object({
    session_id: z.string().min(1),
    capability_id: z.string().min(1),
    input: z.unknown().default({}),
    confirmation_id: z.string().min(1).optional(),
    /** The press in the view that the call follows. */
    press: PressSchema.optional(),
});

/** The page finds the values of this stream by the ID that it gives here. */
const UnitStreamBodySchema = UnitInvokeBodySchema.extend({ stream_id: z.string().min(1) });

const OpenSessionSchema = z.object({
    /** Which version of the view the shell loaded, from `X-Wyco-View-Key`. */
    view_key: z.string().min(1),
    /** The page that the view is on, by the ID that it connected with. The session ends with that connection. */
    page_id: z.string().min(1),
});

const DecideBodySchema = z
    .object({
        stage: ApprovalStageSchema,
        decision: ApprovalDecisionSchema,
        typed: z.string().optional(),
    })
    .strict();

const unitCall = (body: z.infer<typeof UnitInvokeBodySchema>): UnitCallParams => ({
    sessionId: body.session_id,
    capabilityId: body.capability_id,
    input: body.input,
    confirmationId: body.confirmation_id,
    press: body.press,
});

/** Calls by agents and units, the sessions that units call from, and the user's decisions on calls. */
export function callRoutes({ gate, pages }: RouteContext): DaemonRoutes {
    const routes = newRoutes();

    routes.get("/catalogue", (c) =>
        c.json({
            capabilities: gate.registry.catalogue(),
            attestation: gate.registry.attestation(),
        }),
    );

    /** Everything waiting for the user, including private inputs and held payloads. */
    routes.get("/requests", (c) =>
        c.json({
            requests: gate.approvals.list(),
            errors: gate.calls.listShellErrors(),
            agent_access: gate.registry.agentAccess(),
            /** Set while agents may switch programs without asking. */
            free_switching: gate.switching.freeSwitching,
        }),
    );

    routes.post("/requests/:id/decide", async (c) => {
        const parsed = DecideBodySchema.safeParse(await c.req.json());
        if (!parsed.success) {
            return c.json({ error: inWords(parsed.error) }, 400);
        }
        const { stage, decision, typed } = parsed.data;
        return c.json(await gate.decideRequest(c.req.param("id"), stage, decision, typed));
    });

    /** Agents poll here. A released payload is returned once. */
    routes.post("/requests/:id/collect", (c) => {
        const res = gate.approvals.collect(c.req.param("id"));
        if (!res) {
            return c.json({ code: "NOT_FOUND", error: "Request not found or expired" }, 404);
        }
        const pending = ["awaiting_confirmation", "running", "awaiting_release"].includes(res.status);
        return c.json({
            status: pending ? "pending" : res.status,
            ...(res.payload !== undefined ? { signal: res.payload } : {}),
        });
    });

    /**
     * Lets an open view make calls. Only the shell may ask, once it has loaded that version. A
     * program gets its session when it starts, and never through this route.
     */
    routes.post("/units/:id/sessions", async (c) => {
        const unitId = c.req.param("id");
        const record = gate.getUnit(unitId);
        if (!record) {
            return c.json({ error: `Unit "${unitId}" not found` }, 404);
        }
        const parsed = OpenSessionSchema.safeParse(await c.req.json());
        if (!parsed.success) {
            return c.json({ error: "view_key of the loaded view and page_id are required" }, 400);
        }
        if (record.active && record.active.manifest.runs !== "screen") {
            return c.json({ error: `"${unitId}" does not run on the screen` }, 400);
        }

        const page = pages.find(parsed.data.page_id);
        if (!page) {
            return c.json({ code: "NOT_CONNECTED", error: "This page has no connection to wyco" }, 400);
        }

        const session = gate.calls.openSession(unitId, parsed.data.view_key);
        page.openView(session.id);
        return c.json({ session_id: session.id });
    });

    /** Only a view has a page. A program ends when it is stopped. */
    routes.delete("/sessions/:session_id", (c) => {
        const sessionId = c.req.param("session_id");
        pages.ofSession(sessionId)?.closeView(sessionId);
        return c.json({ ok: true });
    });

    /** The user pressed something in a view that waits with `takeControl()`. */
    routes.post("/sessions/:session_id/press", async (c) => {
        const parsed = PressSchema.safeParse(await c.req.json());
        if (!parsed.success) {
            return c.json({ error: inWords(parsed.error) }, 400);
        }
        gate.calls.pressIn(c.req.param("session_id"), parsed.data);
        return c.json({ ok: true });
    });

    /**
     * What a view reads for as long as it wants, from a source or another unit. This only says whether it
     * starts. The page gets the values over its own connection.
     */
    routes.post("/invoke/unit/stream", async (c) => {
        const parsed = UnitStreamBodySchema.safeParse(await c.req.json());
        if (!parsed.success) {
            return c.json({ error: inWords(parsed.error) }, 400);
        }
        const { stream_id: streamId, ...call } = parsed.data;
        const page = pages.ofSession(call.session_id);
        const res = page ? gate.calls.callAsUnit(unitCall(call)) : SESSION_ENDED;
        if (!page || res.status !== "ok") {
            return c.json(res, callStatus(res.status, 403));
        }

        const end = () => ({ end: gate.calls.callerOf(call.session_id) ? { status: "ok" as const } : SESSION_ENDED });
        const failed = (err: unknown) => {
            const code = err instanceof UnitCallError ? err.code : "STREAM_ERROR";
            const message = err instanceof Error ? err.message : String(err);
            return { end: { status: "error" as const, code, message } };
        };
        const events$ = concat(
            res.signal$.pipe(map((signal) => ({ signal }))),
            defer(() => of(end())),
        ).pipe(catchError((err: unknown) => of(failed(err))));
        page.follow(streamId, events$);
        return c.json({ status: "ok" });
    });

    /** The view gave up on it. */
    routes.delete("/invoke/unit/stream/:stream_id", (c) => {
        pages.unfollow(c.req.param("stream_id"));
        return c.json({ ok: true });
    });

    routes.post("/invoke/agent", async (c) => {
        const parsed = AgentInvokeBodySchema.safeParse(await c.req.json());
        if (!parsed.success) {
            return c.json({ error: inWords(parsed.error) }, 400);
        }
        const b = parsed.data;
        const result = await gate.calls.invokeAsAgent({
            actorId: b.session_id,
            capabilityId: b.capability_id,
            tier: b.tier,
            channel: b.channel,
            input: b.input,
            purpose: b.purpose,
        });
        return c.json(result, callStatus(result.status, 202));
    });

    routes.post("/invoke/unit", async (c) => {
        const parsed = UnitInvokeBodySchema.safeParse(await c.req.json());
        if (!parsed.success) {
            return c.json({ error: inWords(parsed.error) }, 400);
        }
        const result = await gate.calls.invokeAsUnit({ ...unitCall(parsed.data), left: c.req.raw.signal });
        return c.json(result, callStatus(result.status, 403));
    });

    return routes;
}
