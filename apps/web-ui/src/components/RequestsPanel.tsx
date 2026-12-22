import { useState } from "react";
import type { ApprovalDecision, ApprovalRequest } from "@wyco/core";
import { decideRequest, type PendingRequests } from "../api.js";

function describe(req: ApprovalRequest): { title: string; approve: string; decline: string } {
    if (req.status === "awaiting_release") {
        return {
            title: "Release this result to the agent?",
            approve: "Release to agent",
            decline: "Don't release",
        };
    }
    if (req.kind === "props") {
        return {
            title: "Let the agent change this app's props?",
            approve: "Apply props",
            decline: "Decline",
        };
    }
    return { title: "Let the agent run this call?", approve: "Run once", decline: "Decline" };
}

function RequestCard({
    req,
    onDecided,
    onError,
}: {
    req: ApprovalRequest;
    onDecided: () => Promise<void>;
    onError: (message: string) => void;
}) {
    const [typed, setTyped] = useState("");
    const [busy, setBusy] = useState(false);
    const release = req.status === "awaiting_release";
    const needsTyped = !release && req.required === "typed_confirm";
    const text = describe(req);
    // What leaves the daemon or takes effect if the user agrees
    const shown = release ? (req.payload as { value?: unknown } | undefined)?.value : req.input;

    const decide = async (decision: ApprovalDecision) => {
        setBusy(true);
        try {
            await decideRequest(
                req.id,
                release ? "release" : "confirmation",
                decision,
                needsTyped ? typed : undefined,
            );
        } catch (err) {
            onError(err instanceof Error ? err.message : String(err));
        }
        await onDecided();
        setBusy(false);
    };

    return (
        <div className="view-json-card">
            <strong>{text.title}</strong>
            <div>
                <code>{req.target}</code>
                {req.disclosure_tier_id && <em> ({req.disclosure_tier_id})</em>}
                {req.labels.map((l) => (
                    <span key={l} className={`tag tag-${l}`}>
                        {l}
                    </span>
                ))}
            </div>
            <div className="muted">Agent's stated purpose: {req.purpose || "none given"}</div>
            <div className="muted">{release ? "Exact result:" : "Exact input:"}</div>
            <pre className="code-box">{JSON.stringify(shown, null, 2)}</pre>
            {release && (
                <p className="muted">Once released, wyco cannot control where the agent sends it.</p>
            )}
            {needsTyped && (
                <div className="typed-confirm-box">
                    <label>
                        Type <code>{req.target}</code> to confirm:{" "}
                        <input type="text" value={typed} onChange={(e) => setTyped(e.target.value)} />
                    </label>
                </div>
            )}
            <div className="app-actions">
                <button
                    className="btn btn-secondary"
                    disabled={busy}
                    onClick={() => void decide("decline")}
                >
                    {text.decline}
                </button>
                <button
                    className="btn btn-primary"
                    disabled={busy || (needsTyped && typed.trim() !== req.target)}
                    onClick={() => void decide("approve")}
                >
                    {text.approve}
                </button>
            </div>
        </div>
    );
}

export function RequestsPanel({
    pending,
    onDecided,
    onError,
}: {
    pending: PendingRequests | null;
    onDecided: () => Promise<void>;
    onError: (message: string) => void;
}) {
    // Calls made by a mounted view are answered in its own modal
    const waiting = (pending?.requests ?? []).filter(
        (r) =>
            r.kind !== "app_call" &&
            (r.status === "awaiting_confirmation" || r.status === "awaiting_release"),
    );
    const access = Object.entries(pending?.agent_access ?? {});

    return (
        <>
            <h2>Agent Requests ({waiting.length})</h2>
            {waiting.length === 0 && <p className="muted">Nothing is waiting for you.</p>}
            {waiting.map((r) => (
                // The stage is part of the key so typed text never carries over to the next decision
                <RequestCard key={`${r.id}:${r.status}`} req={r} onDecided={onDecided} onError={onError} />
            ))}

            {access.length > 0 && (
                <>
                    <strong>Agent access set in wyco.yaml</strong>
                    <ul className="audit-list">
                        {access.map(([id, a]) => (
                            <li key={id}>
                                <code>{id}</code>:{" "}
                                {a === "deny"
                                    ? "not available to agents"
                                    : `always allowed at ${a.allow_tiers.join(", ")}. Results go to agents without a preview.`}
                            </li>
                        ))}
                    </ul>
                </>
            )}

            {(pending?.errors.length ?? 0) > 0 && (
                <div className="gated-errors">
                    <strong>Failed agent calls (Trusted Shell only):</strong>
                    <pre className="code-box">
                        {pending!.errors
                            .slice(-5)
                            .map((e) => `[${e.capability_id}] ${e.message}`)
                            .join("\n")}
                    </pre>
                </div>
            )}
        </>
    );
}
