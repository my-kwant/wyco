import { ApprovalDecisionSchema, ApprovalStageSchema, CallerChannelSchema } from "@wyco/core";
import { streamSSE } from "hono/streaming";
import { concatMap, lastValueFrom, Subject, takeUntil } from "rxjs";
import { z } from "zod";
import { UnitCallError } from "../gate/calls.js";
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

const UnitInvokeBodySchema = z.object({
    session_id: z.string().min(1),
    capability_id: z.string().min(1),
    input: z.unknown().default({}),
    confirmation_id: z.string().min(1).optional(),
});

const OpenSessionSchema = z.object({
    /** Which version of the view the shell loaded, from `X-Wyco-View-Key`. */
    view_key: z.string().min(1),
});

const DecideBodySchema = z
    .object({
        stage: ApprovalStageSchema,
        decision: ApprovalDecisionSchema,
        typed: z.string().optional(),
    })
    .strict();

/** Calls by agents and units, the sessions that units call from, and the user's decisions on calls. */
export function callRoutes({ gate }: RouteContext): DaemonRoutes {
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
        }),
    );

    routes.post("/requests/:id/decide", async (c) => {
        const parsed = DecideBodySchema.safeParse(await c.req.json());
        if (!parsed.success) {
            return c.json({ error: parsed.error.message }, 400);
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
            return c.json({ error: "view_key of the loaded view is required" }, 400);
        }
        if (record.active && record.active.manifest.runs !== "screen") {
            return c.json({ error: `"${unitId}" does not run on the screen` }, 400);
        }

        const session = gate.calls.openSession(unitId, parsed.data.view_key);
        return c.json({ session_id: session.id });
    });

    routes.delete("/sessions/:session_id", (c) => {
        const sessionId = c.req.param("session_id");
        if (gate.calls.callerOf(sessionId)?.runs === "screen") {
            gate.calls.endSession(sessionId);
        }
        return c.json({ ok: true });
    });

    /** What a view reads for as long as it wants, from a source or another unit. */
    routes.post("/invoke/unit/stream", async (c) => {
        const parsed = UnitInvokeBodySchema.safeParse(await c.req.json());
        if (!parsed.success) {
            return c.json({ error: parsed.error.message }, 400);
        }
        const b = parsed.data;
        const res = gate.calls.callAsUnit({
            sessionId: b.session_id,
            capabilityId: b.capability_id,
            input: b.input,
            confirmationId: b.confirmation_id,
        });

        if (res.status !== "ok") {
            return c.json(res, callStatus(res.status, 403));
        }

        return streamSSE(c, async (sse) => {
            const left$ = new Subject<void>();
            sse.onAbort(() => left$.next());
            try {
                const written$ = res.signal$.pipe(
                    takeUntil(left$),
                    concatMap((sig) => sse.writeSSE({ event: "data", data: JSON.stringify(sig) })),
                );
                await lastValueFrom(written$, { defaultValue: undefined });
                if (sse.aborted) {
                    return;
                }

                if (!gate.calls.callerOf(b.session_id)) {
                    const message = "This version of the unit is no longer in use";
                    await sse.writeSSE({
                        event: "error",
                        data: JSON.stringify({ code: "SESSION_ENDED", message }),
                    });
                } else {
                    await sse.writeSSE({ event: "complete", data: "{}" });
                }
            } catch (err) {
                await sse.writeSSE({
                    event: "error",
                    data: JSON.stringify({
                        code: err instanceof UnitCallError ? err.code : "STREAM_ERROR",
                        message: err instanceof Error ? err.message : String(err),
                    }),
                });
            }
        });
    });

    routes.post("/invoke/agent", async (c) => {
        const parsed = AgentInvokeBodySchema.safeParse(await c.req.json());
        if (!parsed.success) {
            return c.json({ error: parsed.error.message }, 400);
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
            return c.json({ error: parsed.error.message }, 400);
        }
        const b = parsed.data;
        const result = await gate.calls.invokeAsUnit({
            sessionId: b.session_id,
            capabilityId: b.capability_id,
            input: b.input,
            confirmationId: b.confirmation_id,
            left: c.req.raw.signal,
        });
        return c.json(result, callStatus(result.status, 403));
    });

    return routes;
}
