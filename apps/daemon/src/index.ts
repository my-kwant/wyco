import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { CallerChannelSchema, ConfirmationModeSchema } from "@wyco/core";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { AuditLog } from "./audit.js";
import { bundleViewComponent, compileAndBundleWatcher } from "./compiler.js";
import { ErrCannotEndorseUntrusted } from "./difc.js";
import { WycoGate } from "./gate.js";
import { McpServerManager } from "./mcp-client.js";
import { parseWycoYaml } from "./registry.js";
import { DiskAppStore } from "./storage.js";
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
export * from "./storage.js";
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

const MIME_TYPES: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".json": "application/json; charset=utf-8",
    ".png": "image/png",
    ".ico": "image/x-icon",
};

function resolveWebUiDistDir(): string | null {
    const candidates = [
        process.env.WYCO_WEB_UI_DIST,
        path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../web-ui/dist"),
    ].filter((p): p is string => Boolean(p));

    for (const dir of candidates) {
        if (fs.existsSync(path.join(dir, "index.html"))) {
            return dir;
        }
    }
    return null;
}

export function createDaemonApp(
    gate = new WycoGate(),
    supervisor = new WorkerSupervisor(gate),
): Hono {
    const app = new Hono();
    const compiledBundles = new Map<string, { watcher?: string; view?: string }>();
    const openAppListeners = new Set<(payload: { app_id: string; props: Record<string, unknown> }) => void>();
    const appPropsListeners = new Set<(payload: { app_id: string; props: Record<string, unknown> }) => void>();
    const webUiDistDir = resolveWebUiDistDir();

    const ensureBundleCompiled = async (
        appId: string,
        kind: "watcher" | "view",
    ): Promise<string | null> => {
        const existing = compiledBundles.get(appId)?.[kind];
        if (existing) return existing;

        const record = gate.getApp(appId);
        const src = record?.sources[kind];
        if (!record || !src) return null;

        const descriptors = gate.registry.descriptorsMap();
        const res =
            kind === "watcher"
                ? await compileAndBundleWatcher(record.plannedManifest, descriptors, src)
                : await bundleViewComponent(record.plannedManifest, descriptors, src, false);
        if (!res.ok || !res.code) return null;

        const bundles = compiledBundles.get(appId) ?? {};
        bundles[kind] = res.code;
        compiledBundles.set(appId, bundles);
        return res.code;
    };

    app.use("*", cors());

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

    app.post("/exposure/:session_id/reset", (c) => {
        const sessionId = c.req.param("session_id");
        const state = gate.exposure.resetSession(sessionId);
        gate.audit.record({
            actor: "agent",
            actor_id: sessionId,
            purpose: "explicit_session_reset",
            action: "reset_session",
            outcome: "modified",
        });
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

    app.get("/apps", (c) => {
        const items = gate.listApps().map((a) => {
            const bundles = compiledBundles.get(a.id);
            return {
                id: a.id,
                lifecycle: a.lifecycle,
                manifest: a.plannedManifest,
                frozen: a.frozenManifest !== null,
                privileged: gate.isAppPrivileged(a.plannedManifest),
                props: a.props,
                requires_reapproval: a.requiresReapproval,
                escalation_reasons: a.escalationReasons,
                has_watcher_bundle: Boolean(bundles?.watcher || a.sources.watcher),
                has_view_bundle: Boolean(bundles?.view || a.sources.view),
                watcher_running: supervisor.isRunning(a.id),
                updated_at: a.updatedAt,
            };
        });
        return c.json({ apps: items });
    });

    app.get("/apps/:id", (c) => {
        const recall = gate.getAppForRecall(c.req.param("id"));
        if (!recall) {
            return c.json({ error: `Application "${c.req.param("id")}" not found` }, 404);
        }
        return c.json(recall);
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
        const body = (await c.req.json()) as {
            watcher?: string;
            view?: string;
            props?: Record<string, unknown>;
            session_id?: string;
        };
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
            const res = await bundleViewComponent(
                record.plannedManifest,
                descriptors,
                body.view,
                false,
            );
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
        gate.recordAppSource(appId, { watcher: body.watcher, view: body.view });

        if (body.props && typeof body.props === "object" && !Array.isArray(body.props)) {
            const propsRes = gate.updateAppProps({
                appId,
                props: body.props,
                sessionId: body.session_id,
            });
            if (propsRes.status !== "ok") {
                return c.json(propsRes, propsRes.status === "awaiting_approval" ? 403 : 400);
            }
        }

        return c.json({
            ok: true,
            compiled: Object.keys(bundles),
        });
    });

    app.post("/apps/:id/props", async (c) => {
        const appId = c.req.param("id");
        const body = (await c.req.json()) as {
            props?: Record<string, unknown>;
            session_id?: string;
            confirmed?: z.infer<typeof ConfirmationModeSchema>;
        };
        if (!body.props || typeof body.props !== "object" || Array.isArray(body.props)) {
            return c.json({ error: "props object is required" }, 400);
        }
        const res = gate.updateAppProps({
            appId,
            props: body.props,
            sessionId: body.session_id,
            confirmed: body.confirmed,
        });
        if (res.status !== "ok") {
            return c.json(res, res.status === "awaiting_approval" ? 403 : 400);
        }
        for (const cb of appPropsListeners) {
            cb({ app_id: appId, props: res.props });
        }
        return c.json(res);
    });

    app.post("/apps/:id/open", async (c) => {
        const appId = c.req.param("id");
        const record = gate.getApp(appId);
        if (!record) {
            return c.json({ error: `Application "${appId}" not found` }, 404);
        }
        const body = (await c.req.json().catch(() => ({}))) as {
            props?: Record<string, unknown>;
            session_id?: string;
            confirmed?: z.infer<typeof ConfirmationModeSchema>;
        };

        if (body.props && typeof body.props === "object" && !Array.isArray(body.props)) {
            const propsRes = gate.updateAppProps({
                appId,
                props: body.props,
                sessionId: body.session_id,
                confirmed: body.confirmed,
            });
            if (propsRes.status !== "ok") {
                return c.json(propsRes, propsRes.status === "awaiting_approval" ? 403 : 400);
            }
        }

        if (!record.frozenManifest) {
            return c.json(
                {
                    ok: false,
                    status: "awaiting_approval",
                    app_id: appId,
                    lifecycle: record.lifecycle,
                    message: "Application must be approved in the Trusted Shell before opening",
                },
                403,
            );
        }

        for (const cb of openAppListeners) {
            cb({ app_id: appId, props: record.props });
        }

        return c.json({
            ok: true,
            app_id: appId,
            lifecycle: record.lifecycle,
            props: record.props,
        });
    });

    app.get("/apps/:id/view-bundle", async (c) => {
        const appId = c.req.param("id");
        const record = gate.getApp(appId);
        if (!record?.frozenManifest) {
            return c.json({ error: `Application "${appId}" is not approved` }, 403);
        }
        const bundle = await ensureBundleCompiled(appId, "view");
        if (!bundle) {
            return c.json({ error: `No compiled view bundle for "${appId}"` }, 404);
        }
        return c.text(bundle, 200, { "Content-Type": "text/javascript; charset=utf-8" });
    });

    app.post("/apps/:id/start", async (c) => {
        const appId = c.req.param("id");
        const bundle = await ensureBundleCompiled(appId, "watcher");
        if (!bundle) {
            return c.json({ error: `No compiled watcher bundle found for "${appId}"` }, 400);
        }
        try {
            supervisor.startWatcher(appId, bundle);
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

    /** SSE stream of authoritative watcher Signal<O> emissions for Trusted Shell -> iframe. */
    app.get("/apps/:id/streams/:stream_id/sse", (c) => {
        const appId = c.req.param("id");
        const streamId = c.req.param("stream_id");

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
                stream.onAbort(() => {
                    unsub();
                    resolve();
                });
            });
        });
    });

    /** SSE stream for app capability subscriptions (e.g. view subscribing to nas.metrics.watch). */
    app.post("/invoke/app/stream", async (c) => {
        const parsed = AppInvokeBodySchema.safeParse(await c.req.json());
        if (!parsed.success) {
            return c.json({ error: parsed.error.message }, 400);
        }
        const b = parsed.data;
        const abort = new AbortController();
        const res = await gate.streamAsApp({
            appId: b.app_id,
            component: b.component,
            capabilityId: b.capability_id,
            input: b.input,
            confirmed: b.confirmed,
            signal: abort.signal,
        });

        if (res.status !== "ok") {
            const statusCode =
                res.status === "awaiting_approval"
                    ? 403
                    : res.status === "rate_limited"
                      ? 429
                      : 400;
            return c.json(res, statusCode);
        }

        return streamSSE(c, async (sse) => {
            sse.onAbort(() => abort.abort());
            try {
                for await (const sig of res.stream) {
                    if (abort.signal.aborted) break;
                    await sse.writeSSE({
                        event: "data",
                        data: JSON.stringify(sig),
                    });
                }
                if (!abort.signal.aborted) {
                    await sse.writeSSE({ event: "complete", data: "{}" });
                }
            } catch (err) {
                await sse.writeSSE({
                    event: "error",
                    data: JSON.stringify({
                        code: "STREAM_ERROR",
                        message: err instanceof Error ? err.message : String(err),
                    }),
                });
            }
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

    /** Trusted-path `/view/json` inspector endpoint (populated by `channel: "view_only"` calls). */
    app.get("/view/json", (c) => c.json({ entries: gate.listViewJson() }));

    /** Trusted Shell live event bus (notifications, /view/json updates, open_app, app_props). */
    app.get("/events/sse", (c) =>
        streamSSE(c, async (sse) => {
            const unsubNotif = supervisor.onNotification((n) => {
                void sse.writeSSE({ event: "notify", data: JSON.stringify(n) });
            });
            const unsubViewJson = gate.onViewJson((entry) => {
                void sse.writeSSE({ event: "view_json", data: JSON.stringify(entry) });
            });
            const onOpenApp = (payload: { app_id: string; props: Record<string, unknown> }) => {
                void sse.writeSSE({ event: "open_app", data: JSON.stringify(payload) });
            };
            const onAppProps = (payload: { app_id: string; props: Record<string, unknown> }) => {
                void sse.writeSSE({ event: "app_props", data: JSON.stringify(payload) });
            };
            openAppListeners.add(onOpenApp);
            appPropsListeners.add(onAppProps);

            await new Promise<void>((resolve) => {
                sse.onAbort(() => {
                    unsubNotif();
                    unsubViewJson();
                    openAppListeners.delete(onOpenApp);
                    appPropsListeners.delete(onAppProps);
                    resolve();
                });
            });
        }),
    );

    app.get("/audit", (c) => c.json({ records: gate.audit.list() }));

    // Serve built Trusted Shell static UI when available (single-command daemon + UI)
    if (webUiDistDir) {
        app.get("/", (c) => {
            const html = fs.readFileSync(path.join(webUiDistDir, "index.html"), "utf8");
            return c.html(html);
        });

        app.get("/assets/*", (c) => {
            const rel = c.req.path.replace(/^\/+/, "");
            const fullPath = path.resolve(webUiDistDir, rel);
            if (!fullPath.startsWith(webUiDistDir) || !fs.existsSync(fullPath)) {
                return c.notFound();
            }
            const ext = path.extname(fullPath);
            const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
            return c.body(fs.readFileSync(fullPath), 200, { "Content-Type": contentType });
        });
    }

    return app;
}

const isEntrypoint =
    process.argv[1] !== undefined &&
    import.meta.url === new URL(`file://${process.argv[1]}`).href;

function resolveConfigPath(rawPath: string): string | null {
    if (path.isAbsolute(rawPath)) {
        return fs.existsSync(rawPath) ? rawPath : null;
    }
    const candidates = [path.resolve(process.cwd(), rawPath)];
    if (process.env.INIT_CWD) {
        candidates.push(path.resolve(process.env.INIT_CWD, rawPath));
    }
    for (const candidate of candidates) {
        if (fs.existsSync(candidate)) {
            return candidate;
        }
    }
    return null;
}

if (isEntrypoint) {
    const port = Number(process.env.WYCO_PORT ?? 3000);
    const stateDir = process.env.WYCO_STATE_DIR ?? path.join(os.homedir(), ".wyco");
    const store = new DiskAppStore(stateDir);
    const audit = new AuditLog(path.join(stateDir, "audit.jsonl"));
    const gate = new WycoGate({ store, audit });
    const supervisor = new WorkerSupervisor(gate);
    const mcpManager = new McpServerManager();

    const rawConfigPath =
        process.env.WYCO_CONFIG ??
        (fs.existsSync(path.join(stateDir, "wyco.yaml"))
            ? path.join(stateDir, "wyco.yaml")
            : undefined);

    if (rawConfigPath) {
        const resolved = resolveConfigPath(rawConfigPath);
        if (!resolved) {
            console.error(
                `wyco daemon error: WYCO_CONFIG="${rawConfigPath}" not found (cwd=${process.cwd()}, INIT_CWD=${process.env.INIT_CWD ?? "unset"})`,
            );
            process.exit(1);
        }
        const yamlText = fs.readFileSync(resolved, "utf8");
        gate.registry.loadConfig(parseWycoYaml(yamlText));
        const discovered = await mcpManager.connectAll(gate.registry, path.dirname(resolved));
        console.log(`wyco daemon loaded ${discovered.length} capability(ies) from ${resolved}`);
    }

    const restored = gate.hydrateFromStore();
    if (restored.length > 0) {
        console.log(`wyco daemon restored ${restored.length} persisted app(s) from ${stateDir}`);
    }

    const app = createDaemonApp(gate, supervisor);
    const hasUi = resolveWebUiDistDir() !== null;
    serve({ fetch: app.fetch, port }, (info) => {
        console.log(`wyco daemon listening on http://127.0.0.1:${info.port}`);
        if (hasUi) {
            console.log(`wyco Trusted Shell UI ready at http://127.0.0.1:${info.port}/`);
        }
    });

    const shutdown = async () => {
        await supervisor.shutdown();
        await mcpManager.shutdown();
        process.exit(0);
    };
    process.on("SIGINT", () => void shutdown());
    process.on("SIGTERM", () => void shutdown());
}
