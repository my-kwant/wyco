import type { ApprovalDecision, ApprovalRequest, CapabilityDescriptor } from "@wyco/core";
import { useState, type ReactNode } from "react";
import { approveApp, decideRequest, declineUpdate, startApp, type AppSummary } from "../api.js";
import { reveal } from "../describe.js";
import { Access, Fields } from "./Disclosure.js";
import { Value } from "./Value.js";

type Caps = ReadonlyMap<string, CapabilityDescriptor>;
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The look reserved for wyco itself. Nothing an app or agent supplies is ever styled this way. */
function Ask({ title, children }: { title: string; children: ReactNode }) {
    return (
        <section className="ask" aria-label={title}>
            <h3>{title}</h3>
            {children}
        </section>
    );
}

function wording(req: ApprovalRequest, appName: string | undefined) {
    if (req.status === "awaiting_release") {
        return { title: "Give this result to the agent?", yes: "Give to agent", no: "Keep private" };
    }
    if (req.kind === "props") {
        return {
            title: `Let the agent change what ${appName ?? req.target} shows?`,
            yes: "Allow change",
            no: "Don't allow",
        };
    }
    return req.kind === "app_call"
        ? { title: `${appName ?? req.actor_id} wants to do this`, yes: "Allow once", no: "Don't allow" }
        : { title: "Let the agent do this?", yes: "Allow once", no: "Don't allow" };
}

export function RequestCard({
    req,
    caps,
    appName,
    onDecided,
}: {
    req: ApprovalRequest;
    caps: Caps;
    appName?: string;
    /** Called after the daemon accepted the decision. */
    onDecided: (approved: boolean) => void;
}) {
    const [typed, setTyped] = useState("");
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const release = req.status === "awaiting_release";
    const needsTyped = !release && req.required === "typed_confirm";
    const cap = req.kind === "props" ? undefined : caps.get(req.target);
    const text = wording(req, appName);
    // Exactly what leaves the daemon or takes effect if the user agrees
    const shown = release ? (req.payload as { value?: unknown } | undefined)?.value : req.input;
    const empty =
        !release && typeof shown === "object" && shown !== null && Object.keys(shown).length === 0;

    const decide = async (decision: ApprovalDecision) => {
        setBusy(true);
        setError(null);
        try {
            await decideRequest(
                req.id,
                release ? "release" : "confirmation",
                decision,
                needsTyped ? typed : undefined,
            );
            onDecided(decision === "approve");
        } catch (err) {
            setError(message(err));
        }
        setBusy(false);
    };

    return (
        <Ask title={text.title}>
            {req.kind !== "props" && (
                <p>
                    {cap?.description ?? "wyco has no description for this."} <code>{req.target}</code>
                </p>
            )}
            {!empty && <Value value={shown} />}
            {release && cap && req.disclosure_tier_id && req.disclosure_tier_id !== "full" && (
                <details>
                    <summary>What was held back</summary>
                    <Fields cap={cap} tier={req.disclosure_tier_id} />
                </details>
            )}
            {req.kind === "agent_call" && (
                <p className="quote">
                    {req.purpose ? <>The agent says: “{reveal(req.purpose)}”</> : "The agent gave no reason."}
                </p>
            )}
            {!release && cap?.effect === "destructive" && <p>This may not be undoable.</p>}
            {!release && req.labels.includes("external") && (
                <p>What you see here will be sent outside this computer.</p>
            )}
            {release && <p>Once the agent has it, wyco can't control where it goes.</p>}
            {needsTyped && (
                <label className="typed">
                    <span>
                        Type <code>{req.target}</code> to allow it
                    </span>
                    <input
                        value={typed}
                        onChange={(e) => setTyped(e.target.value)}
                        autoComplete="off"
                        spellCheck={false}
                    />
                </label>
            )}
            {error && <p role="alert">{error}</p>}
            <div className="ask-actions">
                <button type="button" className="secondary" disabled={busy} onClick={() => void decide("decline")}>
                    {text.no}
                </button>
                <button
                    type="button"
                    disabled={busy || (needsTyped && typed.trim() !== req.target)}
                    onClick={() => void decide("approve")}
                >
                    {text.yes}
                </button>
            </div>
        </Ask>
    );
}

/** Approval of a new program, or of an update that changes what an approved one may reach. */
export function ReviewCard({
    app,
    caps,
    onDone,
    onLater,
}: {
    app: AppSummary;
    caps: Caps;
    onDone: (open: boolean) => Promise<void>;
    onLater: () => void;
}) {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const { manifest, approved_manifest: approved } = app;
    const background = app.has_watcher_bundle;
    // The access list below already shows these two
    const otherReasons = app.escalation_reasons.filter(
        (r) => !/^(Added new capability|Widened disclosure tier)/.test(r),
    );
    const ready = app.has_view_bundle || app.has_watcher_bundle;
    const isPaused = app.paused_by.length > 0;
    let title = `Allow ${manifest.name}?`;
    if (approved) {
        title = isPaused ? `Let ${manifest.name} go on?` : `${manifest.name} wants different access`;
    }

    const approve = async (start: boolean) => {
        setBusy(true);
        setError(null);
        try {
            await approveApp(app.id, app.approval_digest);
            if (start && background && !app.watcher_running) await startApp(app.id);
            await onDone(start && app.has_view_bundle);
        } catch (err) {
            setError(message(err));
            setBusy(false);
        }
    };

    const decline = async () => {
        setBusy(true);
        setError(null);
        try {
            await declineUpdate(app.id, app.approval_digest);
            await onDone(false);
        } catch (err) {
            setError(message(err));
            setBusy(false);
        }
    };

    return (
        <Ask title={title}>
            <p>{manifest.purpose}</p>
            {app.approval_lost && (
                <p>
                    You allowed this app before, but wyco no longer has a record of what that covered. It
                    has stopped until you allow it again.
                </p>
            )}
            {!approved && <p>If you allow it, it can:</p>}
            {approved && isPaused && (
                <p>
                    A source it uses has changed, so it has stopped until you decide. What is different from
                    what you allowed is marked.
                </p>
            )}
            {approved && !isPaused && (
                <p>
                    Changes from version {approved.version} to {manifest.version} are marked. It keeps its
                    current access until you decide.
                </p>
            )}
            {otherReasons.length > 0 && (
                <ul className="reasons">
                    {otherReasons.map((r) => (
                        <li key={r}>{r}</li>
                    ))}
                </ul>
            )}
            <Access
                manifest={manifest}
                approved={approved}
                access={app.access}
                approvedAccess={app.approved_access}
                catalogue={caps}
            />
            {app.view_check === "not_checked" && (
                <p>wyco couldn't test this view before showing it to you, so it may not work.</p>
            )}
            {Object.keys(app.props).length > 0 && (
                <details>
                    <summary>Starting values the agent gave it</summary>
                    <Value value={app.props} />
                </details>
            )}
            <details>
                <summary>Full manifest</summary>
                <pre>{reveal(JSON.stringify(manifest, null, 2))}</pre>
            </details>
            <p className="faint">
                You are allowing this access, not one version of the code. An agent can change the code
                later without asking, as long as it stays within this access.
            </p>
            {error && <p role="alert">{error}</p>}
            <div className="ask-actions">
                <button type="button" className="secondary" onClick={onLater}>
                    Not now
                </button>
                <button type="button" className="secondary" disabled={busy} onClick={() => void decline()}>
                    Decline
                </button>
                {ready && background && !app.watcher_running && (
                    <button type="button" className="secondary" disabled={busy} onClick={() => void approve(false)}>
                        Allow without starting
                    </button>
                )}
                <button type="button" disabled={busy} onClick={() => void approve(ready)}>
                    {!ready || (approved && app.watcher_running)
                        ? "Allow"
                        : background
                          ? "Allow and start"
                          : "Allow and open"}
                </button>
            </div>
        </Ask>
    );
}
