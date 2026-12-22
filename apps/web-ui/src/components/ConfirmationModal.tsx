import { useState } from "react";
import type { ConfirmationMode } from "@wyco/core";

export interface PendingConfirmation {
    appId: string;
    capabilityId: string;
    input: unknown;
    required: ConfirmationMode;
    /** `typed` is checked by the daemon, not only here. */
    resolve: (approved: boolean, typed?: string) => void;
}

export function ConfirmationModal({
    pending,
}: {
    pending: PendingConfirmation | null;
}) {
    const [typedText, setTypedText] = useState("");

    if (!pending) return null;

    const needsTyped = pending.required === "typed_confirm";
    const canApprove = !needsTyped || typedText.trim() === pending.capabilityId;

    const finish = (approved: boolean) => {
        setTypedText("");
        pending.resolve(approved, needsTyped ? typedText : undefined);
    };

    return (
        <div className="modal-backdrop" role="dialog" aria-modal="true">
            <div className="modal-card">
                <div className="modal-header">
                    <span className="badge badge-danger">{pending.required}</span>
                    <h3>Trusted Shell Confirmation Required</h3>
                </div>
                <p className="muted">
                    Application <code>{pending.appId}</code> is requesting to invoke{" "}
                    <code>{pending.capabilityId}</code>.
                </p>
                <pre className="code-box">{JSON.stringify(pending.input, null, 2)}</pre>

                {needsTyped && (
                    <div className="typed-confirm-box">
                        <label>
                            Type <code>{pending.capabilityId}</code> to confirm high-risk action:
                        </label>
                        <input
                            type="text"
                            value={typedText}
                            onChange={(e) => setTypedText(e.target.value)}
                            placeholder={pending.capabilityId}
                        />
                    </div>
                )}

                <div className="modal-actions">
                    <button className="btn btn-secondary" onClick={() => finish(false)}>
                        Deny
                    </button>
                    <button
                        className="btn btn-danger"
                        disabled={!canApprove}
                        onClick={() => finish(true)}
                    >
                        Approve Once
                    </button>
                </div>
            </div>
        </div>
    );
}
