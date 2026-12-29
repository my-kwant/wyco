import type {
    ApplicationLifecycle,
    ApplicationManifest,
    ApprovalDecision,
    ApprovalRequest,
    ApprovalStage,
    BoundaryAttestation,
    CapabilityDescriptor,
    ConfirmationMode,
    DecisionRecord,
    DisclosureTierSpec,
    NotificationLevel,
    Signal,
} from "@wyco/core";
import type { CallResult, SendCall, CapabilityCall } from "./viewCalls.js";

/**
 * The shell is always same-origin with the daemon (Vite proxies in development), so the
 * HttpOnly session cookie is sent and no cross-origin access is needed.
 */
export const DAEMON_URL = window.location.origin;

/** This browser has not been paired with the daemon, or its session ended. */
export class NotPairedError extends Error {}

async function getJson<T>(route: string): Promise<T> {
    const res = await fetch(`${DAEMON_URL}${route}`);
    if (res.status === 401) throw new NotPairedError();
    if (!res.ok) throw new Error(`GET ${route} failed: ${res.status}`);
    return (await res.json()) as T;
}

export async function pairShell(code: string): Promise<boolean> {
    const res = await fetch(`${DAEMON_URL}/shell/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
    });
    return res.ok;
}

export interface PendingRequests {
    requests: ApprovalRequest[];
    /** Without an `app_id` for calls by agents. */
    errors: Array<{ app_id?: string; capability_id: string; message: string; at: number }>;
    agent_access: Record<string, "deny" | { allow_tiers: string[] }>;
}

export const fetchRequests = () => getJson<PendingRequests>("/requests");

export async function decideRequest(
    id: string,
    stage: ApprovalStage,
    decision: ApprovalDecision,
    typed?: string,
): Promise<void> {
    const res = await fetch(`${DAEMON_URL}/requests/${encodeURIComponent(id)}/decide`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ stage, decision, ...(typed === undefined ? {} : { typed }) }),
    });
    if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(err.error ?? `Decision failed: ${res.status}`);
    }
}

export type ViewCheck = "ok" | "problems" | "not_checked";

/** One entry in an app's list of updates. */
export interface RevisionSummary {
    id: string;
    number: number;
    created_at: number;
    origin: "submitted" | "imported";
    status: "active" | "waiting" | "declined" | "previous" | "replaced" | "unfinished" | "outdated";
    /** `policy` when it needed no more access, so nobody was asked. */
    decision: { outcome: "activated" | "declined"; by: "user" | "policy"; at: number } | null;
    view_check: ViewCheck | null;
    /** Null when the saved files are damaged. */
    version: string | null;
    /** Null when there is no earlier version to compare it with. */
    changes: { reasons: string[]; removed: string[]; components: string[] } | null;
}

/** Which update gave an app the access it has. */
export interface AccessOrigin {
    capability_id: string;
    /** Null when that is not known. */
    granted_by: Pick<RevisionSummary, "id" | "number" | "decision"> | null;
}

/** What wyco enforces for one capability of an app, whatever its source says by now. */
export interface AppAccess
    extends Pick<CapabilityDescriptor, "id" | "shape" | "labels" | "effect" | "output_schema"> {
    tier: string;
    shows: DisclosureTierSpec;
    /** The decision it needs before every call. */
    asks: ConfirmationMode;
}

export interface AppSummary {
    id: string;
    /** Tells it from an earlier app with the same ID. Null if none of its updates was ever finished. */
    installation_id: string | null;
    lifecycle: ApplicationLifecycle;
    /** The update waiting for a decision, or else what is in force. */
    manifest: ApplicationManifest;
    approved_manifest: ApplicationManifest | null;
    /** Of the shown version. Empty while that is only a plan. */
    access: AppAccess[];
    approved_access: AppAccess[] | null;
    /** The user approved it, but wyco no longer has a record of what for, so it can't run. */
    approval_lost: boolean;
    /** What its sources say now that the user never agreed to. It is paused if there is any. */
    paused_by: string[];
    frozen: boolean;
    approval_digest: string;
    props: Record<string, unknown>;
    /** A finished update, or a new app, is waiting for the user. */
    requires_reapproval: boolean;
    escalation_reasons: string[];
    /** The user turned down the latest update, and the agent has not sent another. */
    last_update_declined: boolean;
    /** What the render check said about the shown view, or null if nothing was recorded. */
    view_check: ViewCheck | null;
    has_watcher_bundle: boolean;
    has_view_bundle: boolean;
    /** Identifies the view in use. Null when the app has none. */
    view_key: string | null;
    watcher_running: boolean;
    updated_at: number;
}

export interface WatcherNotification {
    id: string;
    app_id: string;
    level: NotificationLevel;
    message: string;
    at: number;
}

export interface GatedErrorEntry {
    app_id: string;
    source: "stderr" | "output_validation" | "protocol";
    message: string;
    at: number;
}

export interface AppStatusDetail {
    id: string;
    lifecycle: ApplicationLifecycle;
    watcher_running: boolean;
    recent_emissions: Signal<unknown>[];
    notifications: WatcherNotification[];
    gated_errors: GatedErrorEntry[];
}

export interface ViewJsonEntry {
    id: string;
    session_id: string;
    capability_id: string;
    purpose: string;
    signal: Signal<unknown>;
    at: number;
}

export interface SourceStatus {
    id: string;
    error?: string;
    /** Why it is not running, although it was. The next call starts it again. */
    stopped?: string;
    /** The user has not said whether it returns private data. */
    privacy_unknown?: true;
    missing_secrets?: string[];
}

export const fetchSources = async () =>
    (await getJson<{ sources: SourceStatus[] }>("/sources")).sources;

export const fetchNotifications = async () =>
    (await getJson<{ notifications: WatcherNotification[] }>("/notifications")).notifications;

export async function fetchCatalogue(): Promise<{
    capabilities: CapabilityDescriptor[];
    attestation: BoundaryAttestation;
}> {
    return getJson("/catalogue");
}

export async function fetchApps(): Promise<AppSummary[]> {
    return (await getJson<{ apps: AppSummary[] }>("/apps")).apps;
}

export async function fetchAppStatus(appId: string): Promise<AppStatusDetail> {
    const res = await fetch(`${DAEMON_URL}/apps/${encodeURIComponent(appId)}/status`);
    if (!res.ok) throw new Error(`GET /apps/${appId}/status failed: ${res.status}`);
    return res.json();
}

export interface ViewBundle {
    code: string;
    /** Equal to the app's `view_key` for as long as this is the view in use. */
    key: string;
}

/** Null while the app is paused. */
export async function fetchViewBundle(appId: string): Promise<ViewBundle | null> {
    const res = await fetch(`${DAEMON_URL}/apps/${encodeURIComponent(appId)}/view-bundle`);
    if (!res.ok) {
        const answer = await res.text();
        if (res.status === 409 && (JSON.parse(answer) as { code?: string }).code === "PAUSED") {
            return null;
        }
        throw new Error(answer);
    }
    const key = res.headers.get("X-Wyco-View-Key");
    if (!key) {
        throw new Error("The daemon did not say which version this is");
    }
    return { code: await res.text(), key };
}

/** Null if the view with this key is no longer the one in use, or the app is paused. */
export async function openViewSession(appId: string, viewKey: string): Promise<string | null> {
    const res = await fetch(`${DAEMON_URL}/apps/${encodeURIComponent(appId)}/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ view_key: viewKey }),
    });
    if ([403, 404, 409].includes(res.status)) {
        return null;
    }
    if (!res.ok) {
        throw new Error(await res.text());
    }
    return ((await res.json()) as { session_id: string }).session_id;
}

export async function closeViewSession(sessionId: string): Promise<void> {
    await fetch(`${DAEMON_URL}/sessions/${encodeURIComponent(sessionId)}`, {
        method: "DELETE",
        keepalive: true,
    });
}

export async function planApp(manifest: ApplicationManifest): Promise<unknown> {
    const res = await fetch(`${DAEMON_URL}/apps/plan`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(manifest),
    });
    if (!res.ok) throw new Error(await res.text());
    return res.json();
}

export async function submitAppSource(
    appId: string,
    body: { watcher?: string; view?: string },
): Promise<unknown> {
    const res = await fetch(`${DAEMON_URL}/apps/${encodeURIComponent(appId)}/source`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(await res.text());
    return res.json();
}

export async function approveApp(appId: string, digest: string): Promise<unknown> {
    const res = await fetch(`${DAEMON_URL}/apps/${encodeURIComponent(appId)}/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ digest }),
    });
    if (!res.ok) throw new Error(await res.text());
    return res.json();
}

export async function declineUpdate(appId: string, digest: string): Promise<void> {
    const res = await fetch(`${DAEMON_URL}/apps/${encodeURIComponent(appId)}/decline`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ digest }),
    });
    if (!res.ok) {
        throw new Error(await res.text());
    }
}

/** False if some of its files are still there. wyco deletes them when it starts again. */
export async function removeApp({ id, installation_id }: AppSummary): Promise<boolean> {
    const route = `/apps/${encodeURIComponent(id)}?installation_id=${installation_id ?? ""}`;
    const res = await fetch(`${DAEMON_URL}${route}`, { method: "DELETE" });
    const answer = (await res.json()) as { files_deleted: boolean; error?: string };
    if (!res.ok) {
        throw new Error(answer.error);
    }
    return answer.files_deleted;
}

/** The latest updates of an app, newest first. */
export const fetchRevisions = async (appId: string) => {
    const route = `/apps/${encodeURIComponent(appId)}/revisions`;
    return (await getJson<{ revisions: RevisionSummary[] }>(route)).revisions;
};

export const fetchAccess = async (appId: string): Promise<AccessOrigin[]> => {
    const route = `/apps/${encodeURIComponent(appId)}/access`;
    return (await getJson<{ access: AccessOrigin[] }>(route)).access;
};

export async function startApp(appId: string): Promise<unknown> {
    const res = await fetch(`${DAEMON_URL}/apps/${encodeURIComponent(appId)}/start`, {
        method: "POST",
    });
    if (!res.ok) throw new Error(await res.text());
    return res.json();
}

export async function stopApp(appId: string): Promise<unknown> {
    const res = await fetch(`${DAEMON_URL}/apps/${encodeURIComponent(appId)}/stop`, {
        method: "POST",
    });
    if (!res.ok) throw new Error(await res.text());
    return res.json();
}

export async function fetchViewJson(): Promise<ViewJsonEntry[]> {
    const res = await fetch(`${DAEMON_URL}/view/json`);
    if (!res.ok) throw new Error(`GET /view/json failed: ${res.status}`);
    const data = (await res.json()) as { entries: ViewJsonEntry[] };
    return data.entries;
}

/** The latest records, oldest first. */
export async function fetchAudit(limit: number): Promise<DecisionRecord[]> {
    const res = await fetch(`${DAEMON_URL}/audit?limit=${limit}`);
    if (!res.ok) throw new Error(`GET /audit failed: ${res.status}`);
    const data = (await res.json()) as { records: DecisionRecord[] };
    return data.records;
}

const postCall = (route: string, params: object, signal: AbortSignal) =>
    fetch(`${DAEMON_URL}${route}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(params),
        signal,
    });

export const invokeAppOnce: SendCall<CapabilityCall> = async (params, onData, abort) => {
    const res = await postCall("/invoke/app", params, abort);
    const result = (await res.json()) as CallResult & { signal?: Signal<unknown> };
    if (result.signal) {
        onData(result.signal);
    }
    return result;
};

/** Reads the SSE stream that `POST /invoke/app/stream` answers with. */
export const invokeAppStream: SendCall<CapabilityCall> = async (params, onData, abort) => {
    const res = await postCall("/invoke/app/stream", params, abort);
    if (!res.ok || !res.body) {
        return (await res.json()) as CallResult;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let currentEvent = "message";

    while (true) {
        const { value, done } = await reader.read();
        if (done) {
            // The daemon always says how a stream ended
            throw new Error("The stream was cut off");
        }
        buffer += decoder.decode(value, { stream: true });

        let idx: number;
        while ((idx = buffer.indexOf("\n")) !== -1) {
            const line = buffer.slice(0, idx).replace(/\r$/, "");
            buffer = buffer.slice(idx + 1);

            if (line === "") {
                currentEvent = "message";
                continue;
            }
            if (line.startsWith("event:")) {
                currentEvent = line.slice(6).trim();
            } else if (line.startsWith("data:")) {
                const raw = line.slice(5).trim();
                if (currentEvent === "data") {
                    onData(JSON.parse(raw) as Signal<unknown>);
                } else if (currentEvent === "complete") {
                    return { status: "ok" };
                } else if (currentEvent === "error") {
                    const { code, message } = JSON.parse(raw) as { code: string; message: string };
                    return { status: "error", code, message, wasOpen: true };
                }
            }
        }
    }
};

/**
 * Follows what an app's program sends its view. The browser reconnects by itself, so this ends only
 * when the daemon refuses. The browser doesn't say why, but it does so once the session has ended.
 */
export const followProgram: SendCall<{ stream_id: string }> = (params, onData, abort) =>
    new Promise((resolve) => {
        const session = encodeURIComponent(params.session_id);
        const stream = encodeURIComponent(params.stream_id);
        const es = new EventSource(`${DAEMON_URL}/sessions/${session}/streams/${stream}/sse`);
        abort.addEventListener("abort", () => es.close());

        let wasOpen = false;
        es.addEventListener("open", () => {
            wasOpen = true;
        });
        es.addEventListener("data", ({ data }: MessageEvent<string>) => onData(JSON.parse(data)));
        es.addEventListener("error", () => {
            if (es.readyState === EventSource.CLOSED) {
                resolve({ status: "error", code: "SESSION_ENDED", wasOpen });
            }
        });
    });
