import type {
    ApplicationLifecycle,
    ApplicationManifest,
    BoundaryAttestation,
    CapabilityDescriptor,
    ConfirmationMode,
    DecisionRecord,
    ExposureState,
    NotificationLevel,
    Signal,
} from "@wyco/core";

const envDaemonUrl = (import.meta as unknown as { env?: Record<string, string> }).env
    ?.VITE_WYCO_DAEMON_URL;

export const DAEMON_URL =
    envDaemonUrl ??
    (typeof window !== "undefined" && window.location.port !== "5173"
        ? window.location.origin
        : "http://127.0.0.1:3000");

export interface AppSummary {
    id: string;
    lifecycle: ApplicationLifecycle;
    manifest: ApplicationManifest;
    frozen: boolean;
    privileged: boolean;
    props: Record<string, unknown>;
    requires_reapproval: boolean;
    escalation_reasons: string[];
    has_watcher_bundle: boolean;
    has_view_bundle: boolean;
    watcher_running: boolean;
    updated_at: number;
}

export interface WatcherNotification {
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

export async function fetchCatalogue(): Promise<{
    capabilities: CapabilityDescriptor[];
    attestation: BoundaryAttestation;
}> {
    const res = await fetch(`${DAEMON_URL}/catalogue`);
    if (!res.ok) throw new Error(`GET /catalogue failed: ${res.status}`);
    return res.json();
}

export async function fetchApps(): Promise<AppSummary[]> {
    const res = await fetch(`${DAEMON_URL}/apps`);
    if (!res.ok) throw new Error(`GET /apps failed: ${res.status}`);
    const data = (await res.json()) as { apps: AppSummary[] };
    return data.apps;
}

export async function fetchAppStatus(appId: string): Promise<AppStatusDetail> {
    const res = await fetch(`${DAEMON_URL}/apps/${encodeURIComponent(appId)}/status`);
    if (!res.ok) throw new Error(`GET /apps/${appId}/status failed: ${res.status}`);
    return res.json();
}

export async function fetchViewBundle(appId: string): Promise<string> {
    const res = await fetch(`${DAEMON_URL}/apps/${encodeURIComponent(appId)}/view-bundle`);
    if (!res.ok) throw new Error(await res.text());
    return res.text();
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

export async function approveApp(appId: string): Promise<unknown> {
    const res = await fetch(`${DAEMON_URL}/apps/${encodeURIComponent(appId)}/approve`, {
        method: "POST",
    });
    if (!res.ok) throw new Error(await res.text());
    return res.json();
}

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

export async function fetchExposure(sessionId: string): Promise<ExposureState> {
    const res = await fetch(`${DAEMON_URL}/exposure/${encodeURIComponent(sessionId)}`);
    if (!res.ok) throw new Error(`GET /exposure failed: ${res.status}`);
    return res.json();
}

export async function declassifyExposureSource(
    sessionId: string,
    sourceId: string,
): Promise<ExposureState> {
    const res = await fetch(`${DAEMON_URL}/exposure/${encodeURIComponent(sessionId)}/declassify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source_id: sourceId }),
    });
    if (!res.ok) {
        const err = (await res.json().catch(() => ({ error: res.statusText }))) as {
            error?: string;
        };
        throw new Error(err.error ?? `HTTP ${res.status}`);
    }
    return res.json();
}

export async function resetExposureSession(sessionId: string): Promise<ExposureState> {
    const res = await fetch(`${DAEMON_URL}/exposure/${encodeURIComponent(sessionId)}/reset`, {
        method: "POST",
    });
    if (!res.ok) throw new Error(`POST /exposure/reset failed: ${res.status}`);
    return res.json();
}

export async function fetchViewJson(): Promise<ViewJsonEntry[]> {
    const res = await fetch(`${DAEMON_URL}/view/json`);
    if (!res.ok) throw new Error(`GET /view/json failed: ${res.status}`);
    const data = (await res.json()) as { entries: ViewJsonEntry[] };
    return data.entries;
}

export async function fetchAudit(): Promise<DecisionRecord[]> {
    const res = await fetch(`${DAEMON_URL}/audit`);
    if (!res.ok) throw new Error(`GET /audit failed: ${res.status}`);
    const data = (await res.json()) as { records: DecisionRecord[] };
    return data.records;
}

export async function invokeAppOnce(params: {
    app_id: string;
    component: "view" | "watcher";
    capability_id: string;
    input: unknown;
    confirmed?: ConfirmationMode;
}): Promise<{
    httpStatus: number;
    body: {
        status: "ok" | "awaiting_approval" | "rate_limited" | "error";
        signal?: Signal<unknown>;
        required_confirmation?: ConfirmationMode;
        code?: string;
        message?: string;
    };
}> {
    const res = await fetch(`${DAEMON_URL}/invoke/app`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(params),
    });
    const body = await res.json();
    return { httpStatus: res.status, body };
}

/**
 * Reads an SSE response stream from `POST /invoke/app/stream` and invokes callbacks for
 * `data`, `complete`, and `error` events.
 */
export async function invokeAppStream(
    params: {
        app_id: string;
        component: "view" | "watcher";
        capability_id: string;
        input: unknown;
        confirmed?: ConfirmationMode;
    },
    handlers: {
        onData: (signal: Signal<unknown>) => void;
        onComplete: () => void;
        onError: (code: string, message: string) => void;
        onAwaitingApproval: (required: ConfirmationMode) => void;
    },
    signal: AbortSignal,
): Promise<void> {
    const res = await fetch(`${DAEMON_URL}/invoke/app/stream`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(params),
        signal,
    });

    if (!res.ok || !res.body) {
        const body = (await res.json().catch(() => ({}))) as {
            status?: string;
            required_confirmation?: ConfirmationMode;
            code?: string;
            message?: string;
        };
        if (body.status === "awaiting_approval" && body.required_confirmation) {
            handlers.onAwaitingApproval(body.required_confirmation);
            return;
        }
        handlers.onError(body.code ?? `HTTP_${res.status}`, body.message ?? res.statusText);
        return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let currentEvent = "message";

    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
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
                        handlers.onData(JSON.parse(raw) as Signal<unknown>);
                    } else if (currentEvent === "complete") {
                        handlers.onComplete();
                    } else if (currentEvent === "error") {
                        const err = JSON.parse(raw) as { code?: string; message?: string };
                        handlers.onError(err.code ?? "STREAM_ERROR", err.message ?? "Stream error");
                    }
                }
            }
        }
    } catch (err) {
        if (!signal.aborted) {
            handlers.onError("NETWORK_ERROR", err instanceof Error ? err.message : String(err));
        }
    }
}
