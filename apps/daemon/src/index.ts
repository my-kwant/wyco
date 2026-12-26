import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import {
    ApprovalDecisionSchema,
    ApprovalStageSchema,
    CallerChannelSchema,
    type ApplicationManifest,
} from "@wyco/core";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie, setCookie } from "hono/cookie";
import { streamSSE } from "hono/streaming";
import { auditTime, map, merge, mergeMap } from "rxjs";
import { z } from "zod";
import { ApprovalError } from "./approvals.js";
import { AuditLog } from "./audit.js";
import {
    DaemonAuth,
    SHELL_COOKIE,
    SHELL_SESSION_TTL_MS,
    isAgentRoute,
    isPublicRoute,
    isTrustedOrigin,
    type CallerRole,
} from "./auth.js";
import { bundleViewComponent, compileAndBundleWatcher } from "./compiler.js";
import { WycoGate, type AppRecord, type PropsAppliedEvent } from "./gate.js";
import { McpServerManager, type SourceStatus } from "./mcp-client.js";
import { ProgramRunner, type BuiltComponent } from "./programs.js";
import { RenderChecker, type RenderReport } from "./render-check.js";
import { RevisionError, type RevisionProposal } from "./revisions.js";
import { SecretStore } from "./secrets.js";
import { SessionError } from "./sessions.js";
import { parseWycoYaml } from "./registry.js";
import { DiskAppStore } from "./storage.js";
import { WorkerSupervisor } from "./supervisor.js";
import { TurnQueue } from "./turns.js";

export * from "./approvals.js";
export * from "./audit.js";
export * from "./escalation.js";
export * from "./auth.js";
export * from "./codegen.js";
export * from "./compiler.js";
export * from "./difc.js";
export * from "./gate.js";
export * from "./mcp-client.js";
export * from "./programs.js";
export * from "./projector.js";
export * from "./ratelimit.js";
export * from "./registry.js";
export * from "./render-check.js";
export * from "./revisions.js";
export * from "./secrets.js";
export * from "./sessions.js";
export * from "./slots.js";
export * from "./storage.js";
export * from "./supervisor.js";
export * from "./validator.js";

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

/** Says what the user was looking at when they decided. */
const DisplayedAppSchema = z.object({ digest: z.string() });

const DecideBodySchema = z
    .object({
        stage: ApprovalStageSchema,
        decision: ApprovalDecisionSchema,
        typed: z.string().optional(),
    })
    .strict();

/**
 * Sent with the shell page. `frame-src` also governs where a generated view may navigate its own
 * frame, which the view's own CSP does not. Keep script/style directives out of this policy: the
 * `srcdoc` iframe inherits it.
 */
const SHELL_CSP = "frame-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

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

function approvalErrorStatus(err: ApprovalError) {
    switch (err.code) {
        case "NOT_FOUND":
            return 404;
        case "TOO_MANY_PENDING":
            return 429;
        default:
            return 409;
    }
}

/** Tells the agent whose turn it is when an app has never been approved. */
function whyNotInstalled(record: AppRecord): { status: string; message: string } {
    if (record.waiting) {
        return {
            status: "awaiting_approval",
            message: "The user has to approve the application in the Trusted Shell before it can open",
        };
    }
    if (record.lastUpdateDeclined) {
        return {
            status: "declined",
            message: "The user declined this application. Ask them what they would like changed",
        };
    }
    return {
        status: "unfinished",
        message: "Submit working source for every component. The user can approve it after that",
    };
}

/**
 * HTTP status for the outcome of a call. A call that waits for approval is accepted (202) when
 * the caller can collect it later, and refused (403) when it has to be made again.
 */
function callStatus<Waiting extends 202 | 403>(outcome: string, whenWaiting: Waiting) {
    switch (outcome) {
        case "ok":
            return 200;
        case "awaiting_approval":
            return whenWaiting;
        case "rate_limited":
            return 429;
        default:
            return 400;
    }
}

const COMPONENT_KINDS = ["watcher", "view"] as const;
type ComponentKind = (typeof COMPONENT_KINDS)[number];

type ViewCheck = NonNullable<RevisionProposal["viewCheck"]>;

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
    opts: DaemonAppOptions = {},
): Hono<{ Variables: { role: CallerRole } }> {
    const auth = opts.auth ?? new DaemonAuth();
    const app = new Hono<{ Variables: { role: CallerRole } }>();
    /** One submission at a time per app, so parts sent together end up in the same update. */
    const submissions = new TurnQueue();
    /** The last view checked for each app, for updates that only change its other parts. */
    const checkedViews = new Map<string, { bundle: string; status: ViewCheck }>();
    const openAppListeners = new Set<(payload: { app_id: string; props: Record<string, unknown> }) => void>();
    const appPropsListeners = new Set<(payload: { app_id: string; props: Record<string, unknown> }) => void>();

    gate.onPropsApplied(({ app_id, props, open }: PropsAppliedEvent) => {
        for (const cb of appPropsListeners) {
            cb({ app_id, props });
        }
        if (open && gate.getApp(app_id)?.active) {
            for (const cb of openAppListeners) {
                cb({ app_id, props });
            }
        }
    });
    const webUiDistDir = resolveWebUiDistDir();

    const buildComponent = (kind: ComponentKind, manifest: ApplicationManifest, source: string) => {
        const build = kind === "watcher" ? compileAndBundleWatcher : bundleViewComponent;
        return build(manifest, gate.registry.descriptorsMap(), source);
    };

    /** A component of the active revision. Never the draft's, nor that of a waiting update. */
    const activeComponent = async (
        appId: string,
        kind: ComponentKind,
    ): Promise<BuiltComponent | null> => {
        const slot = gate.getApp(appId)?.slot;
        const active = slot?.active;
        const component = active?.files[kind];
        const key = slot?.component(kind)?.key;
        if (!active || !component || !key) {
            return null;
        }

        // Imported revisions were saved as source only, so they are built when first opened
        if (component.bundle === undefined) {
            const res = await buildComponent(kind, active.manifest, component.source);
            if (!res.ok || !res.code) {
                return null;
            }
            component.bundle = res.code;
        }
        return { key, bundle: component.bundle };
    };

    const programs = new ProgramRunner(gate, supervisor, (appId) => activeComponent(appId, "watcher"));

    /** Something about the apps changed. Close changes are joined: the shell reloads its list. */
    const appChanges$ = merge(
        gate.slots$.pipe(
            mergeMap((slot) => merge(slot.active$, slot.waiting$)),
            map(() => undefined),
        ),
        supervisor.programChanges$.pipe(map(() => undefined)),
    ).pipe(auditTime(50));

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

    app.onError((err, c) => {
        if (err instanceof ApprovalError) {
            return c.json({ code: err.code, error: err.message }, approvalErrorStatus(err));
        }
        if (err instanceof RevisionError) {
            const status = err.code === "NOT_FOUND" ? 404 : 409;
            return c.json({ code: err.code, error: err.message }, status);
        }
        if (err instanceof SessionError) {
            const status = err.code === "NOT_INSTALLED" ? 403 : 409;
            return c.json({ code: err.code, error: err.message }, status);
        }
        if (err instanceof SyntaxError) {
            return c.json({ error: "Malformed JSON body" }, 400);
        }
        // Unexpected errors may quote private values; keep the detail in the daemon's own log
        console.error("wyco daemon request error:", err);
        return c.json({ error: "Internal error" }, 500);
    });

    /** Exchanges a one-time pairing code for the browser's shell session. */
    app.post("/shell/pair", async (c) => {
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

    app.post("/shell/pair-code", (c) => c.json({ code: auth.createPairCode() }));

    /** Everything waiting for the user, including private inputs and held payloads. */
    app.get("/requests", (c) =>
        c.json({
            requests: gate.approvals.list(),
            errors: gate.listShellErrors(),
            agent_access: gate.registry.agentAccess(),
        }),
    );

    /** Notifications from every program since the daemon started, oldest first. */
    app.get("/notifications", (c) => c.json({ notifications: supervisor.getNotifications() }));

    /** Configured sources, including those that failed to start and why. */
    app.get("/sources", (c) => c.json({ sources: opts.sources?.() ?? [] }));

    app.post("/requests/:id/decide", async (c) => {
        const parsed = DecideBodySchema.safeParse(await c.req.json());
        if (!parsed.success) {
            return c.json({ error: parsed.error.message }, 400);
        }
        const { stage, decision, typed } = parsed.data;
        return c.json(await gate.decideRequest(c.req.param("id"), stage, decision, typed));
    });

    /** Agents poll here. A released payload is returned once. */
    app.post("/requests/:id/collect", (c) => {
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

    app.get("/health", (c) => c.json({ ok: true, service: "wyco-daemon" }));

    app.get("/catalogue", (c) =>
        c.json({
            capabilities: gate.registry.catalogue(),
            attestation: gate.registry.attestation(),
        }),
    );

    app.get("/apps", (c) => {
        // Agents scan this to find an app, then read one in full with GET /apps/:id
        if (c.get("role") === "agent") {
            return c.json({ apps: gate.listAppsForAgent() });
        }

        const items = gate.listApps().map((a) => {
            const manifest = gate.shownManifest(a);
            const shown = a.waiting?.revision ?? a.active;
            return {
                id: a.id,
                lifecycle: a.lifecycle,
                manifest,
                /** What is in force now, so the shell can show what an update changes. */
                approved_manifest: a.active?.manifest ?? null,
                frozen: a.active !== null,
                privileged: gate.isAppPrivileged(manifest),
                /** The decision each granted capability needs before every call. */
                confirmations: gate.confirmationsFor(manifest),
                approved_confirmations: a.active ? gate.confirmationsFor(a.active.manifest) : null,
                approval_digest: gate.approvalDigest(a),
                props: a.props,
                requires_reapproval: a.waiting !== null,
                last_update_declined: a.lastUpdateDeclined,
                /** What the render check said about the shown view, or null if nothing was recorded. */
                view_check: shown?.view_check ?? null,
                escalation_reasons: a.waiting?.reasons ?? [],
                has_watcher_bundle: shown?.files.watcher !== undefined,
                has_view_bundle: shown?.files.view !== undefined,
                /** Changes when the view in use does. Null when the app has none. */
                view_key: a.slot.component("view")?.key ?? null,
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

    app.post("/apps/:id/approve", async (c) => {
        const appId = c.req.param("id");
        if (!gate.getApp(appId)) {
            return c.json({ error: `Application "${appId}" not found` }, 404);
        }
        const parsed = DisplayedAppSchema.safeParse(await c.req.json());
        if (!parsed.success) {
            return c.json({ error: "digest of the displayed application is required" }, 400);
        }

        const { app: record, decision } = gate.approveApp(appId, parsed.data.digest);
        return c.json({ id: record.id, lifecycle: record.lifecycle, decision });
    });

    app.post("/apps/:id/decline", async (c) => {
        const appId = c.req.param("id");
        if (!gate.getApp(appId)) {
            return c.json({ error: `Application "${appId}" not found` }, 404);
        }
        const parsed = DisplayedAppSchema.safeParse(await c.req.json());
        if (!parsed.success) {
            return c.json({ error: "digest of the displayed application is required" }, 400);
        }

        const { app: record, decision } = gate.declineUpdate(appId, parsed.data.digest);
        return c.json({ id: record.id, lifecycle: record.lifecycle, decision });
    });

    app.get("/apps/:id/revisions", (c) => {
        const appId = c.req.param("id");
        if (!gate.getApp(appId)) {
            return c.json({ error: `Application "${appId}" not found` }, 404);
        }
        return c.json({ revisions: gate.listRevisions(appId) });
    });

    /** Which update gave the app each thing it can reach. */
    app.get("/apps/:id/access", (c) => {
        const appId = c.req.param("id");
        if (!gate.getApp(appId)) {
            return c.json({ error: `Application "${appId}" not found` }, 404);
        }
        return c.json({ access: gate.accessOrigins(appId) });
    });

    app.post("/apps/:id/source", async (c) => {
        const appId = c.req.param("id");
        if (!gate.getApp(appId)) {
            return c.json({ error: `Application "${appId}" not found` }, 404);
        }
        const body = (await c.req.json()) as {
            watcher?: string;
            view?: string;
            props?: Record<string, unknown>;
            /** Made-up source values for the render check, by capability id or stream name. */
            sample_data?: Record<string, unknown>;
            session_id?: string;
        };

        const { status, response } = await submissions.run(appId, () =>
            submitSource(appId, c.get("role"), body),
        );
        return c.json(response, status);
    });

    /** What is known about a built view, from its own check or from a revision that has the same one. */
    const viewCheckOf = (record: AppRecord, bundle: string): ViewCheck => {
        const last = checkedViews.get(record.id);
        if (last?.bundle === bundle) {
            return last.status;
        }

        const same = [record.waiting?.revision, record.active].find(
            (revision) => revision?.files.view?.bundle === bundle,
        );
        return same?.view_check ?? "not_checked";
    };

    const submitSource = async (
        appId: string,
        role: CallerRole,
        body: {
            watcher?: unknown;
            view?: unknown;
            props?: Record<string, unknown>;
            sample_data?: Record<string, unknown>;
            session_id?: string;
        },
    ): Promise<{ status: 200 | 202 | 400; response: object }> => {
        // Read once: the plan or the active revision may change while this builds
        const record = gate.getApp(appId)!;
        const manifest = record.plannedManifest;
        const previous = record.active;

        const submitted: Partial<Record<ComponentKind, string>> = {};
        for (const kind of COMPONENT_KINDS) {
            const source = body[kind];
            if (typeof source === "string") {
                submitted[kind] = source;
            }
        }
        const sources = { ...record.sources, ...submitted };

        const diagnostics: Record<string, string[]> = {};
        const unfinished: Record<string, string[]> = {};
        const files: RevisionProposal["files"] = {};
        let warnings: string[] = [];

        for (const kind of COMPONENT_KINDS) {
            const isSubmitted = submitted[kind] !== undefined;
            if (!isSubmitted && !manifest.components[kind]) {
                continue;
            }

            const source = sources[kind];
            if (source === undefined) {
                unfinished[kind] = ["No source submitted yet"];
                continue;
            }

            const res = await buildComponent(kind, manifest, source);
            if (res.ok && res.code) {
                files[kind] = { source, bundle: res.code };
            } else if (isSubmitted) {
                diagnostics[kind] = res.diagnostics;
            } else {
                // Sent earlier, and no longer fits the plan: the rest can still be worked on
                unfinished[kind] = res.diagnostics;
            }

            if (kind === "view" && isSubmitted) {
                warnings = res.warnings ?? [];
            }
        }

        const renderInput = {
            manifest,
            registry: gate.registry.descriptorsMap(),
            // Not the saved props: those can come from the user
            props: body.props,
            sampleData: body.sample_data,
        };
        const sampleProblems = opts.renderChecker?.sampleProblems(renderInput) ?? [];
        if (sampleProblems.length > 0) {
            diagnostics.sample_data = sampleProblems;
        }

        if (Object.keys(diagnostics).length > 0) {
            return { status: 400, response: { ok: false, diagnostics } };
        }

        const viewReport: { warnings?: string[]; render?: RenderReport } = {};
        if (submitted.view !== undefined && files.view) {
            if (warnings.length > 0) {
                viewReport.warnings = warnings;
            }
            if (opts.renderChecker) {
                viewReport.render = await opts.renderChecker.check({
                    ...renderInput,
                    bundle: files.view.bundle,
                });
            }
        }

        // Other problems are only reported: made-up data can look wrong where real data would not
        if (viewReport.render?.status === "broken") {
            const view = [
                ...(viewReport.render.problems ?? []),
                "The view was opened with made-up data and was unusable, so this update was not accepted. If it needs particular values to show anything, supply them in sample_data.",
            ];
            return { status: 400, response: { ok: false, diagnostics: { view }, ...viewReport } };
        }
        if (files.view && viewReport.render) {
            const { status } = viewReport.render;
            checkedViews.set(appId, { bundle: files.view.bundle, status });
        }

        gate.saveDraft(appId, submitted);
        const response: Record<string, unknown> = {
            ok: true,
            compiled: Object.keys(files),
            ...viewReport,
        };

        if (Object.keys(unfinished).length > 0) {
            response.update = "unfinished";
            response.unfinished = unfinished;
        } else {
            const update = gate.submitUpdate(appId, {
                parentId: previous?.id ?? null,
                manifest,
                files,
                viewCheck: files.view && viewCheckOf(record, files.view.bundle),
                actorId: body.session_id,
            });
            response.update = update.status;
            response.revision_id = update.revision.id;
        }

        if (!body.props || typeof body.props !== "object" || Array.isArray(body.props)) {
            return { status: 200, response };
        }

        // The source was accepted either way, so a problem with the props is reported beside it
        const propsRes = gate.updateAppProps({
            appId,
            props: body.props,
            actor: role,
            actorId: body.session_id,
        });
        if (propsRes.status === "ok") {
            return { status: 200, response };
        }

        response.props_status = propsRes.status;
        if (propsRes.status === "error") {
            response.props_error = propsRes.message;
            return { status: 200, response };
        }
        response.request_id = propsRes.request_id;
        return { status: 202, response };
    };

    app.post("/apps/:id/props", async (c) => {
        const appId = c.req.param("id");
        const body = (await c.req.json()) as {
            props?: Record<string, unknown>;
            session_id?: string;
        };
        if (!body.props || typeof body.props !== "object" || Array.isArray(body.props)) {
            return c.json({ error: "props object is required" }, 400);
        }
        const res = gate.updateAppProps({
            appId,
            props: body.props,
            actor: c.get("role"),
            actorId: body.session_id,
        });
        return c.json(res, callStatus(res.status, 202));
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
        };

        if (!record.active) {
            const reason = whyNotInstalled(record);
            return c.json({ ok: false, app_id: appId, lifecycle: record.lifecycle, ...reason }, 403);
        }

        if (body.props && typeof body.props === "object" && !Array.isArray(body.props)) {
            const propsRes = gate.updateAppProps({
                appId,
                props: body.props,
                actor: c.get("role"),
                actorId: body.session_id,
                open: true,
            });
            if (propsRes.status !== "ok") {
                return c.json(propsRes, propsRes.status === "error" ? 400 : 202);
            }
        } else {
            for (const cb of openAppListeners) {
                cb({ app_id: appId, props: record.props });
            }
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
        if (!record?.active) {
            return c.json({ error: `Application "${appId}" is not approved` }, 403);
        }
        const view = await activeComponent(appId, "view");
        if (!view) {
            return c.json({ error: `No compiled view bundle for "${appId}"` }, 404);
        }
        return c.text(view.bundle, 200, {
            "Content-Type": "text/javascript; charset=utf-8",
            // Compared with `view_key` in GET /apps, to see when an open view is out of date
            "X-Wyco-View-Key": view.key,
        });
    });

    app.post("/apps/:id/start", async (c) => {
        const appId = c.req.param("id");
        try {
            await programs.start(appId);
            return c.json({ ok: true, id: appId, lifecycle: "running" });
        } catch (err) {
            return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
        }
    });

    app.post("/apps/:id/stop", async (c) => {
        const appId = c.req.param("id");
        await programs.stop(appId);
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
    /**
     * Lets an open view make calls. Only the shell may ask, once it has loaded that version. A
     * program gets its session when it starts, and never through this route.
     */
    app.post("/apps/:id/sessions", async (c) => {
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

    app.delete("/sessions/:session_id", (c) => {
        const sessionId = c.req.param("session_id");
        if (gate.callerOf(sessionId)?.component === "view") {
            gate.endSession(sessionId);
        }
        return c.json({ ok: true });
    });

    /** What the app's program sends to its view. */
    app.get("/sessions/:session_id/streams/:stream_id/sse", (c) => {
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
    app.post("/invoke/app/stream", async (c) => {
        const parsed = AppInvokeBodySchema.safeParse(await c.req.json());
        if (!parsed.success) {
            return c.json({ error: parsed.error.message }, 400);
        }
        const b = parsed.data;
        const abort = new AbortController();
        const res = await gate.streamAsApp({
            sessionId: b.session_id,
            capabilityId: b.capability_id,
            input: b.input,
            confirmationId: b.confirmation_id,
            signal: abort.signal,
        });

        if (res.status !== "ok") {
            return c.json(res, callStatus(res.status, 403));
        }

        return streamSSE(c, async (sse) => {
            sse.onAbort(() => abort.abort());
            try {
                for await (const sig of res.stream) {
                    if (abort.signal.aborted) {
                        break;
                    }
                    await sse.writeSSE({
                        event: "data",
                        data: JSON.stringify(sig),
                    });
                }
                if (!gate.callerOf(b.session_id)) {
                    const message = "This version of the app is no longer in use";
                    await sse.writeSSE({
                        event: "error",
                        data: JSON.stringify({ code: "SESSION_ENDED", message }),
                    });
                } else if (!abort.signal.aborted) {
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
            actorId: b.session_id,
            capabilityId: b.capability_id,
            tier: b.tier,
            channel: b.channel,
            input: b.input,
            purpose: b.purpose,
        });
        return c.json(result, callStatus(result.status, 202));
    });

    app.post("/invoke/app", async (c) => {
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
        });
        return c.json(result, callStatus(result.status, 403));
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
            const unsubRequests = gate.approvals.onChange(() => {
                // Only a nudge: the shell fetches details from /requests
                void sse.writeSSE({ event: "requests", data: "{}" });
            });
            // Also only a nudge: the shell fetches the list from /apps
            const changes = appChanges$.subscribe(() => {
                void sse.writeSSE({ event: "apps", data: "{}" });
            });
            openAppListeners.add(onOpenApp);
            appPropsListeners.add(onAppProps);

            await new Promise<void>((resolve) => {
                sse.onAbort(() => {
                    unsubNotif();
                    unsubViewJson();
                    unsubRequests();
                    changes.unsubscribe();
                    openAppListeners.delete(onOpenApp);
                    appPropsListeners.delete(onAppProps);
                    resolve();
                });
            });
        }),
    );

    app.get("/audit", (c) => {
        const limit = Number(c.req.query("limit")) || undefined;
        return c.json({ records: gate.audit.list({ limit }) });
    });

    // Serve built Trusted Shell static UI when available (single-command daemon + UI)
    if (webUiDistDir) {
        app.get("/", (c) => {
            const html = fs.readFileSync(path.join(webUiDistDir, "index.html"), "utf8");
            return c.html(html, 200, {
                "Content-Security-Policy": SHELL_CSP,
                "Referrer-Policy": "no-referrer",
            });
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
    const secrets = new SecretStore(stateDir);
    const renderChecker = new RenderChecker();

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
        const discovered = await mcpManager.connectAll(
            gate.registry,
            path.dirname(resolved),
            // A key set for this launch wins over the saved one
            (name) => process.env[name] || secrets.get(name),
        );
        console.log(`wyco daemon loaded ${discovered.length} capability(ies) from ${resolved}`);
    }

    const restored = gate.hydrateFromStore();
    if (restored.length > 0) {
        console.log(`wyco daemon restored ${restored.length} persisted app(s) from ${stateDir}`);
    }

    const auth = new DaemonAuth({ stateDir });
    const devOrigins = process.env.WYCO_DEV_ORIGIN ? [process.env.WYCO_DEV_ORIGIN] : [];
    const app = createDaemonApp(gate, supervisor, {
        auth,
        devOrigins,
        sources: () => mcpManager.sources(),
        renderChecker,
    });
    const hasUi = resolveWebUiDistDir() !== null;
    serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, (info) => {
        console.log(`wyco daemon listening on http://127.0.0.1:${info.port}`);
        if (hasUi) {
            console.log(
                `Open the Trusted Shell (link works once, for 5 minutes):\nhttp://127.0.0.1:${info.port}/#pair=${auth.createPairCode()}`,
            );
        }
    });

    const shutdown = async () => {
        await supervisor.shutdown();
        await renderChecker.close();
        await mcpManager.shutdown();
        process.exit(0);
    };
    process.on("SIGINT", () => void shutdown());
    process.on("SIGTERM", () => void shutdown());
}
