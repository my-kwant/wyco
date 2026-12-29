import { z } from "zod";
import { activeComponent } from "../apps/components.js";
import type { RunnableRevision } from "../apps/slots.js";
import type { Submission } from "../apps/submissions.js";
import type { AppRecord, WycoGate } from "../gate/gate.js";
import { requesterOf } from "./auth.js";
import { newRoutes, type DaemonRoutes, type RouteContext } from "./context.js";

/** Says what the user was looking at when they decided. */
const DisplayedAppSchema = z.object({ digest: z.string() });

/** Tells the agent whose turn it is when an app has never been approved. */
function whyNotInstalled(record: AppRecord): { status: string; message: string } {
    if (record.waiting) {
        return {
            status: "awaiting_approval",
            message: "The user has to approve the application in the Trusted Shell before it can open",
        };
    }
    if (record.declined) {
        return {
            status: "declined",
            message: "The user declined this application. Ask them what they would like changed",
        };
    }
    if (record.lost) {
        return {
            status: "unfinished",
            message: "wyco no longer has a record of what the user allowed. Submit the source again, and they can approve it after that",
        };
    }
    return {
        status: "unfinished",
        message: "Submit working source for every component. The user can approve it after that",
    };
}

/** Tells the agent why an app that the user approved is not running, and whose turn it is. */
function whyPaused({ slot, waiting }: AppRecord): { status: string; message: string } {
    const next = waiting
        ? "The user has been asked whether it may go on"
        : "Submit an update that fits what its sources offer now";
    return {
        status: "paused",
        message: `The application is paused, because a source changed: ${slot.pausedBy.join("; ")}. ${next}`,
    };
}

/** What the shell shows of each capability, as it is enforced. Its wording is in the catalogue. */
function shownAccess(gate: WycoGate, revision: RunnableRevision) {
    return [...gate.accessInForce(revision).values()].map(
        ({ id, shape, labels, effect, tier, shows, output_schema, asks }) => ({
            id,
            shape,
            labels,
            effect,
            tier,
            shows,
            output_schema,
            asks: asks.mode,
        }),
    );
}

/** Planning, submitting, approving, opening and running apps. */
export function appRoutes({
    gate,
    supervisor,
    programs,
    submissions,
    opened$,
}: RouteContext): DaemonRoutes {
    const routes = newRoutes();

    routes.get("/apps", (c) => {
        // Agents scan this to find an app, then read one in full with GET /apps/:id
        if (c.get("role") === "agent") {
            return c.json({ apps: gate.listAppsForAgent() });
        }

        const items = gate.listApps().map((a) => {
            const manifest = gate.shownManifest(a);
            const shown = a.waiting?.revision ?? a.active;
            return {
                id: a.id,
                /** The history names it too, so that an earlier app with this ID isn't taken for it. */
                installation_id: gate.installationId(a.id),
                lifecycle: a.lifecycle,
                manifest,
                /** What is in force now, so the shell can show what an update changes. */
                approved_manifest: a.active?.manifest ?? null,
                frozen: a.active !== null,
                /** What each capability of the shown version means. Empty while that is a plan. */
                access: shown ? shownAccess(gate, shown) : [],
                approved_access: a.active ? shownAccess(gate, a.active) : null,
                /** It was approved, but wyco no longer has a record of what for, so it can't run. */
                approval_lost: a.lost !== null,
                /** What its sources say now that the user never agreed to. It is paused if there is any. */
                paused_by: a.slot.pausedBy,
                approval_digest: gate.approvalDigest(a),
                props: a.props,
                requires_reapproval: a.waiting !== null,
                last_update_declined: a.declined !== null,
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

    routes.get("/apps/:id", (c) => {
        const recall = gate.getAppForRecall(c.req.param("id"));
        if (!recall) {
            return c.json({ error: `Application "${c.req.param("id")}" not found` }, 404);
        }
        return c.json(recall);
    });

    routes.post("/apps/plan", async (c) => {
        try {
            const manifest = await c.req.json();
            const result = gate.planApp(manifest);
            return c.json(result);
        } catch (err) {
            return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
        }
    });

    routes.post("/apps/:id/approve", async (c) => {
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

    routes.post("/apps/:id/decline", async (c) => {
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

    /** Not for agents, and without a digest: an agent could keep changing that, and so prevent it. */
    routes.delete("/apps/:id", async (c) => {
        const appId = c.req.param("id");
        if (!gate.getApp(appId)) {
            return c.json({ error: `Application "${appId}" not found` }, 404);
        }
        // What the user was asked about. Another app may have the ID by now
        const shown = c.req.query("installation_id");
        if (shown !== undefined && shown !== (gate.installationId(appId) ?? "")) {
            return c.json({ error: "The app changed since you were asked. Close this and look at it again." }, 409);
        }

        let filesDeleted: boolean;
        try {
            filesDeleted = gate.removeApp(appId);
        } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            return c.json({ error: `Could not remove "${appId}": ${reason}` }, 500);
        }

        await programs.stop(appId);
        supervisor.forgetMessages(appId);
        return c.json({ ok: true, files_deleted: filesDeleted });
    });

    routes.get("/apps/:id/revisions", (c) => {
        const appId = c.req.param("id");
        if (!gate.getApp(appId)) {
            return c.json({ error: `Application "${appId}" not found` }, 404);
        }
        return c.json({ revisions: gate.listRevisions(appId) });
    });

    /** Which update gave the app each thing it can reach. */
    routes.get("/apps/:id/access", (c) => {
        const appId = c.req.param("id");
        if (!gate.getApp(appId)) {
            return c.json({ error: `Application "${appId}" not found` }, 404);
        }
        return c.json({ access: gate.accessOrigins(appId) });
    });

    routes.post("/apps/:id/source", async (c) => {
        const appId = c.req.param("id");
        if (!gate.getApp(appId)) {
            return c.json({ error: `Application "${appId}" not found` }, 404);
        }
        const body = (await c.req.json()) as Submission & { session_id?: unknown };

        const by = requesterOf(c.get("role"), body.session_id);
        const { status, response } = await submissions.submit(appId, by, body);
        return c.json(response, status);
    });

    routes.post("/apps/:id/open", async (c) => {
        const appId = c.req.param("id");
        const record = gate.getApp(appId);
        if (!record) {
            return c.json({ error: `Application "${appId}" not found` }, 404);
        }
        const body = (await c.req.json().catch(() => ({}))) as {
            props?: Record<string, unknown>;
            session_id?: unknown;
        };

        const isPaused = record.slot.pausedBy.length > 0;
        if (!record.active || isPaused) {
            const reason = isPaused ? whyPaused(record) : whyNotInstalled(record);
            return c.json({ ok: false, app_id: appId, lifecycle: record.lifecycle, ...reason }, 403);
        }

        if (body.props && typeof body.props === "object" && !Array.isArray(body.props)) {
            const propsRes = gate.updateAppProps({
                appId,
                props: body.props,
                by: requesterOf(c.get("role"), body.session_id),
                open: true,
            });
            if (propsRes.status !== "ok") {
                return c.json(propsRes, propsRes.status === "error" ? 400 : 202);
            }
        } else {
            opened$.next({ app_id: appId, props: record.props });
        }

        return c.json({
            ok: true,
            app_id: appId,
            lifecycle: record.lifecycle,
            props: record.props,
        });
    });

    routes.get("/apps/:id/view-bundle", (c) => {
        const appId = c.req.param("id");
        const record = gate.getApp(appId);
        if (!record?.active) {
            return c.json({ error: `Application "${appId}" is not approved` }, 403);
        }
        const view = activeComponent(gate, appId, "view");
        if (!view) {
            return c.json({ error: `No compiled view bundle for "${appId}"` }, 404);
        }
        return c.text(view.bundle, 200, {
            "Content-Type": "text/javascript; charset=utf-8",
            // Compared with `view_key` in GET /apps, to see when an open view is out of date
            "X-Wyco-View-Key": view.key,
        });
    });

    routes.post("/apps/:id/start", async (c) => {
        const appId = c.req.param("id");
        try {
            await programs.start(appId);
            return c.json({ ok: true, id: appId, lifecycle: "running" });
        } catch (err) {
            return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
        }
    });

    routes.post("/apps/:id/stop", async (c) => {
        const appId = c.req.param("id");
        await programs.stop(appId);
        return c.json({ ok: true, id: appId, lifecycle: "stopped" });
    });

    routes.get("/apps/:id/status", (c) => {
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

    return routes;
}
