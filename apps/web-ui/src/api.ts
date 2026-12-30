import type {
    ApprovalDecision,
    ApprovalRequest,
    ApprovalStage,
    AskReason,
    BoundaryAttestation,
    CapabilityDescriptor,
    ConfirmationMode,
    DecisionRecord,
    DisclosureTierSpec,
    NotificationLevel,
    Signal,
    UnitLifecycle,
    UnitManifest,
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
    if (res.status === 401) {
        throw new NotPairedError();
    }
    if (!res.ok) {
        throw new Error(`GET ${route} failed: ${res.status}`);
    }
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
    /** Without an `unit_id` for calls by agents. */
    errors: Array<{ unit_id?: string; capability_id: string; message: string; at: number }>;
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

/** One entry in a unit's list of updates. */
export interface RevisionSummary {
    id: string;
    number: number;
    created_at: number;
    status: "active" | "waiting" | "declined" | "previous" | "replaced" | "outdated";
    /** `policy` when it needed no more access, so nobody was asked. */
    decision: { outcome: "activated" | "declined"; by: "user" | "policy"; at: number } | null;
    view_check: ViewCheck | null;
    /** Its saved files are, so it can't run. */
    is_damaged: boolean;
    /** Null when there is no earlier version to compare it with. */
    changes: { reasons: string[]; removed: string[]; code: boolean } | null;
}

/** Which update gave a unit the access it has. */
export interface AccessOrigin {
    capability_id: string;
    /** Null when that is not known. */
    granted_by: Pick<RevisionSummary, "id" | "number" | "decision"> | null;
}

/** What wyco enforces for one capability of a unit, whatever its source says by now. */
export interface UnitAccess
    extends Pick<CapabilityDescriptor, "id" | "shape" | "labels" | "effect" | "output_schema"> {
    tier: string;
    shows: DisclosureTierSpec;
    /** Why wyco would ask before every call. */
    reasons: AskReason[];
    /** The decision it needs before every call, after what the user switched off. */
    asks: ConfirmationMode;
}

export interface UnitSummary {
    id: string;
    /** Tells it from an earlier unit with the same ID. Null if none of its updates was ever finished. */
    installation_id: string | null;
    lifecycle: UnitLifecycle;
    /** The update waiting for a decision, or else what is in force. */
    manifest: UnitManifest;
    approved_manifest: UnitManifest | null;
    /** Of the shown version. Empty while that is only a plan. */
    access: UnitAccess[];
    approved_access: UnitAccess[] | null;
    /** What the user doesn't want to be asked about, for the shown version and for the one in force. */
    unasked: AskReason[];
    approved_unasked: AskReason[];
    /** What its sources say now that the user never agreed to. It is paused if there is any. */
    paused_by: string[];
    /**
     * The units that one decision covers, with this one: each after those that it uses. Empty while
     * nothing waits for the user.
     */
    decided_with: string[];
    /** The same for all of them. */
    approval_digest: string;
    /** What a view is given. */
    input: Record<string, unknown>;
    escalation_reasons: string[];
    /** The user turned down the latest update, and the agent has not sent another. */
    last_update_declined: boolean;
    /** What the render check said about the shown view, or null if nothing was recorded. */
    view_check: ViewCheck | null;
    /** Identifies the view in use. Null while there is none. */
    view_key: string | null;
    running: boolean;
    /** The user did that. Or else it runs only for as long as another unit uses it. */
    switched_on: boolean;
    /** How many errors its program wrote. */
    problems: number;
    updated_at: number;
}

export interface UnitNotification {
    id: string;
    unit_id: string;
    level: NotificationLevel;
    message: string;
    at: number;
}

export interface GatedErrorEntry {
    unit_id: string;
    source: "stderr" | "output_validation" | "protocol";
    message: string;
    at: number;
}

export interface UnitStatusDetail {
    id: string;
    lifecycle: UnitLifecycle;
    running: boolean;
    notifications: UnitNotification[];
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
    (await getJson<{ notifications: UnitNotification[] }>("/notifications")).notifications;

export async function fetchCatalogue(): Promise<{
    capabilities: CapabilityDescriptor[];
    attestation: BoundaryAttestation;
}> {
    return getJson("/catalogue");
}

export async function fetchUnits(): Promise<UnitSummary[]> {
    return (await getJson<{ units: UnitSummary[] }>("/units")).units;
}

export async function fetchUnitStatus(unitId: string): Promise<UnitStatusDetail> {
    const res = await fetch(`${DAEMON_URL}/units/${encodeURIComponent(unitId)}/status`);
    if (!res.ok) {
        throw new Error(`GET /units/${unitId}/status failed: ${res.status}`);
    }
    return res.json();
}

export interface ViewBundle {
    code: string;
    /** Equal to the unit's `view_key` for as long as this is the view in use. */
    key: string;
}

/** Null while the unit is paused. */
export async function fetchViewBundle(unitId: string): Promise<ViewBundle | null> {
    const res = await fetch(`${DAEMON_URL}/units/${encodeURIComponent(unitId)}/view-bundle`);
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

/** Null if the view with this key is no longer the one in use, or the unit is paused. */
export async function openViewSession(unitId: string, viewKey: string): Promise<string | null> {
    const res = await fetch(`${DAEMON_URL}/units/${encodeURIComponent(unitId)}/sessions`, {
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

const postJson = (route: string, body: object) =>
    fetch(`${DAEMON_URL}${route}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
    });

export async function planUnits(units: Record<string, UnitManifest>): Promise<void> {
    const res = await postJson("/units/plan", { units });
    if (!res.ok) {
        throw new Error(await res.text());
    }
}

export async function submitSources(units: Record<string, { source: string }>): Promise<void> {
    const res = await postJson("/units/source", { units });
    if (!res.ok) {
        throw new Error(await res.text());
    }
}

/**
 * Allows the waiting update of a unit, and those that belong to it. `unasked` is what the user doesn't
 * want to be asked about in each of them.
 */
export async function approveUnits(
    unitId: string,
    digest: string,
    unasked: Record<string, AskReason[]>,
): Promise<void> {
    const res = await postJson(`/units/${encodeURIComponent(unitId)}/approve`, { digest, unasked });
    if (!res.ok) {
        throw new Error(await res.text());
    }
}

/** Says what the user doesn't want to be asked about before the calls of a unit. */
export async function setUnasked(
    { id, installation_id }: UnitSummary,
    unasked: AskReason[],
): Promise<void> {
    const res = await postJson(`/units/${encodeURIComponent(id)}/questions`, { unasked, installation_id });
    if (!res.ok) {
        const answer = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(answer.error ?? `Couldn't change the questions: ${res.status}`);
    }
}

export async function declineUpdates(unitId: string, digest: string): Promise<void> {
    const res = await postJson(`/units/${encodeURIComponent(unitId)}/decline`, { digest });
    if (!res.ok) {
        throw new Error(await res.text());
    }
}

/** False if some of its files are still there. wyco deletes them when it starts again. */
export async function removeUnit({ id, installation_id }: UnitSummary): Promise<boolean> {
    const route = `/units/${encodeURIComponent(id)}?installation_id=${installation_id ?? ""}`;
    const res = await fetch(`${DAEMON_URL}${route}`, { method: "DELETE" });
    const answer = (await res.json()) as { files_deleted: boolean; error?: string };
    if (!res.ok) {
        throw new Error(answer.error);
    }
    return answer.files_deleted;
}

/** The code of the update that waits, or null if none does any more. */
export const fetchWaitingCode = async (unitId: string): Promise<string | null> =>
    (await getJson<{ source: string | null }>(`/units/${encodeURIComponent(unitId)}/waiting-code`)).source;

/** The latest updates of a unit, newest first. */
export const fetchRevisions = async (unitId: string) => {
    const route = `/units/${encodeURIComponent(unitId)}/revisions`;
    return (await getJson<{ revisions: RevisionSummary[] }>(route)).revisions;
};

export const fetchAccess = async (unitId: string): Promise<AccessOrigin[]> => {
    const route = `/units/${encodeURIComponent(unitId)}/access`;
    return (await getJson<{ access: AccessOrigin[] }>(route)).access;
};

export async function startUnit(unitId: string): Promise<unknown> {
    const res = await fetch(`${DAEMON_URL}/units/${encodeURIComponent(unitId)}/start`, {
        method: "POST",
    });
    if (!res.ok) {
        throw new Error(await res.text());
    }
    return res.json();
}

export async function stopUnit(unitId: string): Promise<unknown> {
    const res = await fetch(`${DAEMON_URL}/units/${encodeURIComponent(unitId)}/stop`, {
        method: "POST",
    });
    if (!res.ok) {
        throw new Error(await res.text());
    }
    return res.json();
}

export async function fetchViewJson(): Promise<ViewJsonEntry[]> {
    const res = await fetch(`${DAEMON_URL}/view/json`);
    if (!res.ok) {
        throw new Error(`GET /view/json failed: ${res.status}`);
    }
    const data = (await res.json()) as { entries: ViewJsonEntry[] };
    return data.entries;
}

/** The latest records, oldest first. */
export async function fetchAudit(limit: number): Promise<DecisionRecord[]> {
    const res = await fetch(`${DAEMON_URL}/audit?limit=${limit}`);
    if (!res.ok) {
        throw new Error(`GET /audit failed: ${res.status}`);
    }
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

export const invokeOnce: SendCall<CapabilityCall> = async (params, onData, abort) => {
    const res = await postCall("/invoke/unit", params, abort);
    const result = (await res.json()) as CallResult & { signal?: Signal<unknown> };
    if (result.signal) {
        onData(result.signal);
    }
    return result;
};

/** Reads the SSE stream that `POST /invoke/unit/stream` answers with. */
export const invokeStream: SendCall<CapabilityCall> = async (params, onData, abort) => {
    const res = await postCall("/invoke/unit/stream", params, abort);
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
