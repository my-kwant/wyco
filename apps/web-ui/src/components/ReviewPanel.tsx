import type { CapabilityDescriptor } from "@wyco/core";
import { useState } from "react";
import { approveApp, declineUpdate, startApp, type AppSummary } from "../api.js";
import { quoted, reveal, sinceRead } from "../describe.js";
import { Access } from "./Disclosure.js";
import { Panel } from "./Panel.js";
import { Value } from "./Value.js";

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Approval of a new app, or of an update that changes what an approved one may reach. */
export function ReviewPanel({
    opened,
    latest,
    caps,
    onDone,
    onClose,
}: {
    /** The app as it was when the user opened this. */
    opened: AppSummary;
    /** The app as it is now, or undefined if nothing about it waits any more. */
    latest: AppSummary | undefined;
    caps: ReadonlyMap<string, CapabilityDescriptor>;
    /** Called after the daemon accepted the decision, with the version it was about. */
    onDone: (decided: AppSummary, open: boolean) => Promise<void>;
    onClose: () => void;
}) {
    // What the user is reading stays as it is until they ask for the new version
    const [read, setRead] = useState(opened);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const since = sinceRead(read, latest);
    const app = since === "same" && latest ? latest : read;
    const { manifest, approved_manifest: approved } = app;
    const background = app.has_watcher_bundle;
    const isPaused = app.paused_by.length > 0;
    // The access list below already shows these two
    const otherReasons = app.escalation_reasons.filter(
        (r) => !/^(Added new capability|Widened disclosure tier)/.test(r),
    );

    const name = quoted(manifest.name, 60);
    let title = `Allow ${name}?`;
    if (approved) {
        title = isPaused ? `Let ${name} go on?` : `${name} wants different access`;
    }

    const decide = async (work: () => Promise<boolean>) => {
        setBusy(true);
        setError(null);
        try {
            await onDone(app, await work());
        } catch (err) {
            setError(message(err));
            setBusy(false);
        }
    };
    const approve = (start: boolean) =>
        decide(async () => {
            await approveApp(app.id, app.approval_digest);
            if (start && background && !app.watcher_running) await startApp(app.id);
            return start && app.has_view_bundle;
        });
    const decline = () =>
        decide(async () => {
            await declineUpdate(app.id, app.approval_digest);
            return false;
        });

    let allow = "Allow and open";
    if (approved && app.watcher_running) {
        allow = "Allow";
    } else if (background) {
        allow = "Allow and start";
    }

    const answers = (
        <>
            <button type="button" className="secondary" onClick={onClose}>
                Not now
            </button>
            <button type="button" className="secondary" disabled={busy} onClick={() => void decline()}>
                Decline
            </button>
            {background && !app.watcher_running && (
                <button type="button" className="secondary" disabled={busy} onClick={() => void approve(false)}>
                    Allow without starting
                </button>
            )}
            <button type="button" disabled={busy} onClick={() => void approve(true)}>
                {allow}
            </button>
        </>
    );
    // While an answer is on its way, a change is the answer itself
    const notice = busy || since === "same" ? null : since;

    return (
        <Panel
            title={title}
            onClose={onClose}
            actions={
                <>
                    {error && <p role="alert">{error}</p>}
                    {notice === "changed" && (
                        <p role="alert">
                            This changed while you were reading. Above is the earlier version, which can no longer
                            be allowed.
                        </p>
                    )}
                    {notice === "gone" && (
                        <p role="alert">
                            This no longer waits for you. It was answered in another window, or something it
                            depends on changed.
                        </p>
                    )}
                    <div className="ask-actions">
                        {notice === null && answers}
                        {notice !== null && (
                            <button type="button" className="secondary" onClick={onClose}>
                                {notice === "gone" ? "Close" : "Not now"}
                            </button>
                        )}
                        {notice === "changed" && latest && (
                            <button
                                type="button"
                                onClick={() => {
                                    setRead(latest);
                                    setError(null);
                                }}
                            >
                                Show the new version
                            </button>
                        )}
                    </div>
                </>
            }
        >
            {/* A new version starts at the top, with nothing unfolded */}
            <div className="review" key={read.approval_digest}>
                <p className="quote">The agent says: {quoted(manifest.purpose)}</p>
                {app.approval_lost && (
                    <p>
                        You allowed this app before, but wyco no longer has a record of what that covered. It
                        has stopped until you allow it again.
                    </p>
                )}
                {!approved && <p>If you allow it, it can:</p>}
                {approved && isPaused && (
                    <p>
                        A source it uses has changed, so it has stopped until you decide. What is different
                        from what you allowed is marked.
                    </p>
                )}
                {approved && !isPaused && (
                    <p>
                        Changes from version {quoted(approved.version, 20)} to {quoted(manifest.version, 20)}{" "}
                        are marked. It keeps its current access until you decide.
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
                    What stands in “quotation marks” was written by the agent or a source, and wyco hasn't
                    checked it. You are allowing this access, not one version of the code. An agent can change
                    the code later without asking, as long as it stays within this access.
                </p>
            </div>
        </Panel>
    );
}
