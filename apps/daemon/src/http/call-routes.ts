import { ApprovalDecisionSchema, ApprovalStageSchema, CallerChannelSchema } from "@wyco/core";
import { streamSSE } from "hono/streaming";
import { concatMap, lastValueFrom, Subject, takeUntil } from "rxjs";
import { z } from "zod";
import { HeldAnswerError } from "../gate/gate.js";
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

const AppInvokeBodySchema = z.object({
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

/** Calls by agents and apps, the sessions that apps call from, and the user's decisions on calls. */
export function callRoutes({ gate, supervisor }: RouteContext): DaemonRoutes {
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
            errors: gate.listShellErrors(),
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
    routes.post("/apps/:id/sessions", async (c) => {
        const appId = c.req.param("id");
        if (!gate.getApp(appId)) {
            return c.json({ error: `Application "${appId}" not found` }, 404);
        }
        const parsed = OpenSessionSchema.safeParse(await c.req.json());
        if (!parsed.success) {
            return c.json({ error: "view_key of the loaded view is required" }, 400);
        }

        const session = gate.openSession(appId, "view", parsed.data.view_key);
        return c.json({ session_id: session.id });
    });

    routes.delete("/sessions/:session_id", (c) => {
        const sessionId = c.req.param("session_id");
        if (gate.callerOf(sessionId)?.component === "view") {
            gate.endSession(sessionId);
        }
        return c.json({ ok: true });
    });

    /** What the app's program sends to its view. */
    routes.get("/sessions/:session_id/streams/:stream_id/sse", (c) => {
        const streamId = c.req.param("stream_id");
        const caller = gate.callerOf(c.req.param("session_id"));
        if (!caller) {
            return c.json({ code: "SESSION_ENDED", error: "This version is no longer in use" }, 410);
        }

        const { appId, ended } = caller;
        const { view } = gate.getApp(appId)?.active?.manifest.components ?? {};
        if (caller.component !== "view" || !view?.allowed_streams?.includes(streamId)) {
            return c.json({ code: "FORBIDDEN_STREAM", error: `Not allowed to follow "${streamId}"` }, 403);
        }

        return streamSSE(c, async (stream) => {
            for (const past of supervisor.getRecentEmissions(appId, streamId)) {
                await stream.writeSSE({
                    event: "data",
                    data: JSON.stringify(past),
                });
            }

            const unsub = supervisor.subscribeStream(appId, streamId, (sig) => {
                void stream.writeSSE({
                    event: "data",
                    data: JSON.stringify(sig),
                });
            });

            await new Promise<void>((resolve) => {
                stream.onAbort(resolve);
                ended.addEventListener("abort", () => resolve(), { once: true });
                if (ended.aborted) {
                    resolve();
                }
            });
            unsub();
        });
    });

    /** SSE stream for app capability subscriptions (e.g. view subscribing to nas.metrics.watch). */
    routes.post("/invoke/app/stream", async (c) => {
        const parsed = AppInvokeBodySchema.safeParse(await c.req.json());
        if (!parsed.success) {
            return c.json({ error: parsed.error.message }, 400);
        }
        const b = parsed.data;
        const res = gate.callAsApp({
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

                if (!gate.callerOf(b.session_id)) {
                    const message = "This version of the app is no longer in use";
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
                        code: err instanceof HeldAnswerError ? err.code : "STREAM_ERROR",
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
        const result = await gate.invokeAsAgent({
            actorId: b.session_id,
            capabilityId: b.capability_id,
            tier: b.tier,
            channel: b.channel,
            input: b.input,
            purpose: b.purpose,
        });
        return c.json(result, callStatus(result.status, 202));
    });

    routes.post("/invoke/app", async (c) => {
        const parsed = AppInvokeBodySchema.safeParse(await c.req.json());
        if (!parsed.success) {
            return c.json({ error: parsed.error.message }, 400);
        }
        const b = parsed.data;
        const result = await gate.invokeAsApp({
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
