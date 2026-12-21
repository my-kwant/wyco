import { serve } from "@hono/node-server";
import { CallerChannelSchema, ConfirmationModeSchema } from "@wyco/core";
import { Hono } from "hono";
import { z } from "zod";
import { bundleViewComponent, compileAndBundleWatcher } from "./compiler.js";
import { ErrCannotEndorseUntrusted } from "./difc.js";
import { WycoGate } from "./gate.js";
import { WorkerSupervisor } from "./supervisor.js";

export * from "./audit.js";
export * from "./codegen.js";
export * from "./compiler.js";
export * from "./difc.js";
export * from "./gate.js";
export * from "./mcp-client.js";
export * from "./projector.js";
export * from "./ratelimit.js";
export * from "./registry.js";
export * from "./supervisor.js";
export * from "./validator.js";

const AgentInvokeBodySchema = z.object({
    session_id: z.string().min(1),
    capability_id: z.string().min(1),
    tier: z.string().min(1).optional(),
    channel: CallerChannelSchema.default("agent"),
    input: z.unknown().default({}),
    purpose: z.string().default(""),
    confirmed: ConfirmationModeSchema.optional(),
});

const AppInvokeBodySchema = z.object({
    app_id: z.string().min(1),
    component: z.enum(["view", "watcher"]),
    capability_id: z.string().min(1),
    input: z.unknown().default({}),
    confirmed: ConfirmationModeSchema.optional(),
});

export function createDaemonApp(
    gate = new WycoGate(),
    supervisor = new WorkerSupervisor(gate),
): Hono {
    const app = new Hono();
    const compiledBundles = new Map<string, { watcher?: string; view?: string }>();

    app.get("/health", (c) => c.json({ ok: true, service: "wyco-daemon" }));

    app.get("/catalogue", (c) =>
        c.json({
            capabilities: gate.registry.catalogue(),
            attestation: gate.registry.attestation(),
        }),
    );

    app.post("/sessions", async (c) => {
        const body = (await c.req.json().catch(() => ({}))) as { session_id?: string };
        const state = gate.exposure.getOrCreateSession(body.session_id);
        return c.json(state);
    });

    app.get("/exposure/:session_id", (c) => {
        const state = gate.exposure.getOrCreateSession(c.req.param("session_id"));
        return c.json(state);
    });

    app.post("/exposure/:session_id/declassify", async (c) => {
        const sessionId = c.req.param("session_id");
        const body = (await c.req.json()) as { source_id?: string };
        if (!body.source_id) {
            return c.json({ error: "source_id is required" }, 400);
        }
        try {
            const state = gate.declassifySource(sessionId, body.source_id);
            return c.json(state);
        } catch (err) {
            if (err instanceof ErrCannotEndorseUntrusted) {
                return c.json({ code: err.code, error: err.message }, 403);
            }
            return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
        }
    });

    app.post("/apps/plan", async (c) => {
        try {
            const manifest = await c.req.json();
            const result = gate.planApp(manifest);
            return c.json(result);
        } catch (err) {
            return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
        }
    });

    app.post("/apps/:id/approve", (c) => {
        try {
            const { app: record, decision } = gate.approveApp(c.req.param("id"));
            return c.json({
                id: record.id,
                lifecycle: record.lifecycle,
                decision,
            });
        } catch (err) {
            return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
        }
    });

    app.post("/apps/:id/source", async (c) => {
        const appId = c.req.param("id");
        const record = gate.getApp(appId);
        if (!record) {
            return c.json({ error: `Application "${appId}" not found` }, 404);
        }
        const body = (await c.req.json()) as { watcher?: string; view?: string };
        const descriptors = gate.registry.descriptorsMap();
        const bundles = compiledBundles.get(appId) ?? {};
        const diagnostics: Record<string, string[]> = {};

        if (typeof body.watcher === "string") {
            const res = await compileAndBundleWatcher(
                record.plannedManifest,
                descriptors,
                body.watcher,
            );
            if (!res.ok || !res.code) {
                diagnostics.watcher = res.diagnostics;
            } else {
                bundles.watcher = res.code;
            }
        }

        if (typeof body.view === "string") {
            const res = await bundleViewComponent(record.plannedManifest, descriptors, body.view);
            if (!res.ok || !res.code) {
                diagnostics.view = res.diagnostics;
            } else {
                bundles.view = res.code;
            }
        }

        if (Object.keys(diagnostics).length > 0) {
            return c.json({ ok: false, diagnostics }, 400);
        }

        compiledBundles.set(appId, bundles);
        return c.json({
            ok: true,
            compiled: Object.keys(bundles),
        });
    });

    app.post("/apps/:id/start", (c) => {
        const appId = c.req.param("id");
        const bundles = compiledBundles.get(appId);
        if (!bundles?.watcher) {
            return c.json({ error: `No compiled watcher bundle found for "${appId}"` }, 400);
        }
        try {
            supervisor.startWatcher(appId, bundles.watcher);
            return c.json({ ok: true, id: appId, lifecycle: "running" });
        } catch (err) {
            return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
        }
    });

    app.post("/apps/:id/stop", async (c) => {
        const appId = c.req.param("id");
        await supervisor.stopWatcher(appId);
        return c.json({ ok: true, id: appId, lifecycle: "stopped" });
    });

    app.get("/apps/:id/status", (c) => {
        const appId = c.req.param("id");
        const record = gate.getApp(appId);
        if (!record) {
            return c.json({ error: `Application "${appId}" not found` }, 404);
        }
        return c.json({
            id: record.id,
            lifecycle: record.lifecycle,
            watcher_running: supervisor.isRunning(appId),
            recent_emissions: supervisor.getRecentEmissions(appId),
            notifications: supervisor.getNotifications(appId),
            gated_errors: supervisor.getGatedErrors(appId),
        });
    });

    app.post("/invoke/agent", async (c) => {
        const parsed = AgentInvokeBodySchema.safeParse(await c.req.json());
        if (!parsed.success) {
            return c.json({ error: parsed.error.message }, 400);
        }
        const b = parsed.data;
        const result = await gate.invokeAsAgent({
            sessionId: b.session_id,
            capabilityId: b.capability_id,
            tier: b.tier,
            channel: b.channel,
            input: b.input,
            purpose: b.purpose,
            confirmed: b.confirmed,
        });
        const statusCode =
            result.status === "ok"
                ? 200
                : result.status === "awaiting_approval"
                  ? 403
                  : result.status === "rate_limited"
                    ? 429
                    : 400;
        return c.json(result, statusCode);
    });

    app.post("/invoke/app", async (c) => {
        const parsed = AppInvokeBodySchema.safeParse(await c.req.json());
        if (!parsed.success) {
            return c.json({ error: parsed.error.message }, 400);
        }
        const b = parsed.data;
        const result = await gate.invokeAsApp({
            appId: b.app_id,
            component: b.component,
            capabilityId: b.capability_id,
            input: b.input,
            confirmed: b.confirmed,
        });
        const statusCode =
            result.status === "ok"
                ? 200
                : result.status === "awaiting_approval"
                  ? 403
                  : result.status === "rate_limited"
                    ? 429
                    : 400;
        return c.json(result, statusCode);
    });

    app.get("/audit", (c) => c.json({ records: gate.audit.list() }));

    return app;
}

const isEntrypoint =
    process.argv[1] !== undefined &&
    import.meta.url === new URL(`file://${process.argv[1]}`).href;

if (isEntrypoint) {
    const port = Number(process.env.WYCO_PORT ?? 3000);
    const app = createDaemonApp();
    serve({ fetch: app.fetch, port }, (info) => {
        console.log(`wyco daemon listening on http://127.0.0.1:${info.port}`);
    });
}
