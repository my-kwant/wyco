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
    Grant,
    Signal,
    UnitLifecycle,
    UnitManifest,
} from "@wyco/core";
import type { ReportedPress } from "@wyco/core/shell";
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

/**
 * True if wyco serves another version of the page by now than this one, because it was updated and started
 * again while the page was open. The build names the page's script after its contents.
 */
export async function isPageOutdated(): Promise<boolean> {
    const script = document.querySelector("script[type=module][src]")?.getAttribute("src");
    const res = await fetch(`${DAEMON_URL}/`, { cache: "no-store" });
    return Boolean(script) && res.ok && !(await res.text()).includes(`"${script}"`);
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
    /** When the user turned it on again, if they had turned it off. */
    turned_on_at?: number;
}

/** What wyco enforces for one capability of a unit, whatever its source says by now. */
export interface UnitAccess
    extends Pick<CapabilityDescriptor, "id" | "shape" | "labels" | "asks_when" | "output_schema"> {
    tier: string;
    /** Whether it may start this program. Missing for anything that following starts, or that is no program. */
    start?: boolean;
    /** What the program can change then, by capability ID. Goes with `start`. */
    changes?: string[];
    shows: DisclosureTierSpec;
    /** Why wyco would ask before every call. */
    reasons: AskReason[];
    /** The decision it needs before every call, after what the user switched off. */
    asks: ConfirmationMode;
}

/** An optional part of a unit that the user turned off, with what it would do if it were on. */
export interface TurnedOffPart {
    grant: Grant;
    access: UnitAccess;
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
    /** What the user turned off of each of these two. Neither its manifest nor its access has it. */
    turned_off: TurnedOffPart[];
    approved_turned_off: TurnedOffPart[];
    /** What the user doesn't want to be asked about, for the shown version and for the one in force. */
    unasked: AskReason[];
    approved_unasked: AskReason[];
    /** What its sources say now that the user never agreed to. It is paused if there is any. */
    paused_by: string[];
    /** The capabilities that it tried to use in vain: wyco has to ask first, and can't in a program. */
    blocked: string[];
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
    level: "info" | "warn" | "alert";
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

/**
 * Null if the view with this key is no longer the one in use, or the unit is paused. The session ends with
 * the connection of the page.
 */
export async function openViewSession(unitId: string, viewKey: string, pageId: string): Promise<string | null> {
    const res = await fetch(`${DAEMON_URL}/units/${encodeURIComponent(unitId)}/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ view_key: viewKey, page_id: pageId }),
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
    await fetch(`${DAEMON_URL}/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
}

const postJson = (route: string, body: object, signal?: AbortSignal) =>
    fetch(`${DAEMON_URL}${route}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal,
    });

/** The user pressed something in a view that waits with `takeControl()`. */
export const reportPress = (sessionId: string, press: ReportedPress) =>
    postJson(`/sessions/${encodeURIComponent(sessionId)}/press`, press);

export async function planUnits(units: Record<string, UnitManifest>): Promise<void> {
    const res = await postJson("/units/plan", { units });
    if (!res.ok) {
        throw new Error(await res.text());
    }
}

/** Sends the code of units that are planned, and submits all of them together. */
export async function submitUnits(sources: Record<string, string>): Promise<void> {
    const send = async (route: string, body: object) => {
        const res = await postJson(route, body);
        if (!res.ok) {
            throw new Error(await res.text());
        }
    };
    for (const [id, source] of Object.entries(sources)) {
        await send(`/units/${encodeURIComponent(id)}/try`, { source });
    }
    await send("/units/submit", { unit_ids: Object.keys(sources) });
}

/** What only one app at a time may change, such as a light. */
export interface DeviceStatus {
    source: string;
    /** Such as "the light". */
    name: string;
    /**
     * The apps that use it. The first one is in control, and the others go on in this order. `unit_id` is null for
     * what an agent changed. Empty while the device is locked.
     */
    stack: DevicePlace[];
    /** The runs that the user still has to answer about. */
    asking: DeviceRequest[];
    /**
     * The units that are refused without a question, because the user dropped them. While the device is locked,
     * all that use it or try to.
     */
    refused: string[];
    /** Set while no app may change it: until when, or until the user unlocks it. */
    locked: { until: number | null } | null;
    /** Why it doesn't respond. Apps have to wait then, or their changes fail. */
    problem: string | null;
    priorities: DevicePriority[];
}

export interface DevicePlace {
    id: string;
    unit_id: string | null;
    /** Until when, if the user lent it for a time. */
    until: number | null;
}

/** An app wants what another one is using. */
export interface DeviceRequest {
    id: string;
    unit_id: string;
    since: number;
}

/** One unit may always interrupt another. */
export interface DevicePriority {
    unit_id: string;
    over: string;
}

/** Whether, and for how long, a unit gets what another one has. */
export type Handover = "no" | "until_done" | "one_hour" | "always";

export const fetchDevices = async () => (await getJson<{ devices: DeviceStatus[] }>("/devices")).devices;

async function mustWork(sent: Promise<Response>): Promise<void> {
    const res = await sent;
    if (!res.ok) {
        const answer = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(answer.error ?? `That didn't work: ${res.status}`);
    }
}

export type AgentChoice = "allow" | "one_hour" | "ask" | "block";

/** Something that agents can do, and whether they may without asking. */
export interface AgentAction {
    /** The ID of what they call, or `start:<unit>` or `stop:<unit>`. */
    id: string;
    source: string;
    /** Why wyco asks before it, as long as the user chooses nothing else. */
    reasons: AskReason[];
    /** What the user can choose. Nothing if `wyco.yaml` decides. */
    choices: AgentChoice[];
    rule: "allow" | "ask" | "block";
    /** When it asks again, if it does. */
    until: number | null;
}

export interface AgentRules {
    actions: AgentAction[];
    /** The capabilities that `wyco.yaml` keeps agents from. */
    denied: string[];
}

export const fetchAgentRules = () => getJson<AgentRules>("/agents");

export const chooseForAgents = (ids: string[], choice: AgentChoice) =>
    mustWork(postJson("/agents/choose", { ids, choice }));

const changeDevice = (source: string, action: string, body: object) =>
    mustWork(postJson(`/devices/${encodeURIComponent(source)}/${action}`, body));

/** Without `minutes`, until the user unlocks it. */
export const lockDevice = (source: string, minutes: number | null) => changeDevice(source, "lock", { minutes });

export const unlockDevice = (source: string) => changeDevice(source, "unlock", {});

export const answerDevice = (source: string, id: string, handover: Handover) =>
    changeDevice(source, "answer", { id, handover });

/** Drops all apps above this place. */
export const returnDevice = (source: string, id: string) => changeDevice(source, "return", { id });

/** Drops all apps. */
export const clearDevice = (source: string) => changeDevice(source, "clear", {});

export const dropPriority = (source: string, priority: DevicePriority) =>
    changeDevice(source, "drop-priority", priority);

/** What the user wants for each unit that they decide on, by unit ID and then by what it uses. */
export type PartsByUnit = Record<string, string[]>;

/** What depends on which parts of an update the user turned off. */
export type Reviewed = Pick<
    UnitSummary,
    "manifest" | "access" | "turned_off" | "unasked" | "escalation_reasons" | "approval_digest"
>;

/** How the waiting update of a unit, and those that belong to it, would be with exactly these parts turned off. */
export async function reviewWith(unitId: string, turnedOff: PartsByUnit): Promise<Record<string, Reviewed>> {
    const res = await postJson(`/units/${encodeURIComponent(unitId)}/review`, { turned_off: turnedOff });
    if (!res.ok) {
        throw new Error(await res.text());
    }
    return ((await res.json()) as { units: Record<string, Reviewed> }).units;
}

/**
 * Allows the waiting update of a unit, and those that belong to it. `unasked` is what the user doesn't
 * want to be asked about in each of them.
 */
export async function approveUnits(
    unitId: string,
    digest: string,
    { unasked, turnedOff }: { unasked: Record<string, AskReason[]>; turnedOff: PartsByUnit },
): Promise<void> {
    const res = await postJson(`/units/${encodeURIComponent(unitId)}/approve`, {
        digest,
        unasked,
        turned_off: turnedOff,
    });
    if (!res.ok) {
        throw new Error(await res.text());
    }
}

/** Says what the user doesn't want to be asked about before the calls of a unit. */
export const setUnasked = ({ id, installation_id }: UnitSummary, unasked: AskReason[]) =>
    mustWork(postJson(`/units/${encodeURIComponent(id)}/questions`, { unasked, installation_id }));

/** Turns off exactly these optional parts of a unit in use. */
export const setTurnedOff = ({ id, installation_id }: UnitSummary, turnedOff: string[]) =>
    mustWork(postJson(`/units/${encodeURIComponent(id)}/parts`, { turned_off: turnedOff, installation_id }));

/** `unwanted` is what the user said they don't want. Their agent hears it. */
export async function declineUpdates(unitId: string, digest: string, unwanted: PartsByUnit): Promise<void> {
    const res = await postJson(`/units/${encodeURIComponent(unitId)}/decline`, { digest, unwanted });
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

export const invokeOnce: SendCall<CapabilityCall> = async (params, onData, abort) => {
    const res = await postJson("/invoke/unit", params, abort);
    const result = (await res.json()) as CallResult & { signal?: Signal<unknown> };
    if (result.signal) {
        onData(result.signal);
    }
    return result;
};
