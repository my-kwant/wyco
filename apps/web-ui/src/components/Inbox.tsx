import type { ApprovalRequest, CapabilityDescriptor } from "@wyco/core";
import { useState } from "react";
import type { AppSummary, PendingRequests, WatcherNotification } from "../api.js";
import { reveal } from "../describe.js";
import { Icon, Time } from "./Icon.js";
import { RequestCard } from "./Questions.js";

const LEVEL_LABEL = { alert: "Alert", warn: "Warning", info: "" } as const;

/** One entry per program: its latest message, with earlier ones folded underneath. */
function NoteGroup({
    name,
    notes,
    readAt,
    muted,
    onOpen,
    onClear,
    onMute,
}: {
    name: string;
    notes: WatcherNotification[];
    readAt: number;
    muted: boolean;
    onOpen?: () => void;
    onClear: () => void;
    onMute: () => void;
}) {
    const [open, setOpen] = useState(false);
    const latest = notes[0]!;
    const rest = notes.slice(1);
    return (
        <article className="note" data-level={muted ? "info" : latest.level} data-unread={!muted && latest.at > readAt}>
            <header>
                {onOpen ? (
                    <button type="button" className="note-app" onClick={onOpen}>
                        {name}
                    </button>
                ) : (
                    <span className="note-app">{name}</span>
                )}
                <Time at={latest.at} />
                <button type="button" className="icon-button" aria-label={`Clear ${name}`} onClick={onClear}>
                    <Icon name="close" />
                </button>
            </header>
            <p>
                {LEVEL_LABEL[latest.level] && <strong>{LEVEL_LABEL[latest.level]}: </strong>}
                {reveal(latest.message)}
            </p>
            {open && (
                <ol className="earlier">
                    {rest.map((n) => (
                        <li key={n.id}>
                            <Time at={n.at} /> {reveal(n.message)}
                        </li>
                    ))}
                </ol>
            )}
            <footer>
                {rest.length > 0 && (
                    <button type="button" className="link" aria-expanded={open} onClick={() => setOpen(!open)}>
                        {open ? "Hide earlier" : `${rest.length} earlier`}
                    </button>
                )}
                <button type="button" className="link" onClick={onMute}>
                    {muted ? "Unmute" : "Mute"}
                </button>
            </footer>
        </article>
    );
}

function reviewLine(app: AppSummary): string {
    if (app.paused_by.length > 0) {
        return "is paused until you decide";
    }
    return app.approved_manifest ? "wants different access" : "is waiting for your approval";
}

export function Inbox({
    requests,
    reviews,
    errors,
    notifications,
    apps,
    caps,
    readAt,
    muted,
    onReview,
    onShowApp,
    onDecided,
    onClear,
    onMute,
    onClose,
    desktopAlerts,
}: {
    requests: ApprovalRequest[];
    reviews: AppSummary[];
    errors: PendingRequests["errors"];
    notifications: WatcherNotification[];
    apps: ReadonlyMap<string, AppSummary>;
    caps: ReadonlyMap<string, CapabilityDescriptor>;
    readAt: number;
    muted: string[];
    onReview: (appId: string) => void;
    onShowApp: (appId: string) => void;
    onDecided: () => void;
    onClear: (appIds: string[]) => void;
    onMute: (appId: string) => void;
    onClose: () => void;
    desktopAlerts: { on: boolean; toggle: () => void } | null;
}) {
    const nameOf = (id: string) => apps.get(id)?.manifest.name ?? id;
    const groups = new Map<string, WatcherNotification[]>();
    for (const n of notifications) {
        const group = groups.get(n.app_id);
        if (group) group.push(n);
        else groups.set(n.app_id, [n]);
    }
    const waiting = requests.length + reviews.length;
    // The others that are paused can be reviewed
    const stuck = [...apps.values()].filter((a) => a.paused_by.length > 0 && !a.requires_reapproval);

    return (
        <aside className="inbox" aria-label="Inbox">
            <div className="inbox-head">
                <h2>Inbox</h2>
                <button type="button" className="icon-button" aria-label="Hide inbox" onClick={onClose}>
                    <Icon name="close" />
                </button>
            </div>

            <div aria-live="polite">
                {reviews.map((app) => (
                    <button type="button" key={app.id} className="ask ask-row" onClick={() => onReview(app.id)}>
                        <strong>{app.manifest.name}</strong>
                        {reviewLine(app)}
                    </button>
                ))}
                {stuck.map((app) => (
                    <button type="button" key={app.id} className="stopped-row" onClick={() => onShowApp(app.id)}>
                        <strong>{app.manifest.name}</strong>
                        is paused, because a source changed
                    </button>
                ))}
                {requests.map((r) =>
                    r.kind === "app_call" ? (
                        <button type="button" key={r.id} className="ask ask-row" onClick={() => onShowApp(r.actor_id)}>
                            <strong>{nameOf(r.actor_id)}</strong> is waiting for your answer
                        </button>
                    ) : (
                        // The stage is in the key, so typed text never carries over to the next decision
                        <RequestCard
                            key={`${r.id}:${r.status}`}
                            req={r}
                            caps={caps}
                            appName={r.kind === "props" ? nameOf(r.target) : undefined}
                            onDecided={onDecided}
                        />
                    ),
                )}
            </div>

            {groups.size > 0 && (
                <section aria-label="Notifications">
                    <div className="inbox-head">
                        <h3>From your apps</h3>
                        <button type="button" className="link" onClick={() => onClear([...groups.keys()])}>
                            Clear all
                        </button>
                    </div>
                    {[...groups].map(([appId, notes]) => (
                        <NoteGroup
                            key={appId}
                            name={nameOf(appId)}
                            notes={notes}
                            readAt={readAt}
                            muted={muted.includes(appId)}
                            onOpen={apps.get(appId)?.has_view_bundle ? () => onShowApp(appId) : undefined}
                            onClear={() => onClear([appId])}
                            onMute={() => onMute(appId)}
                        />
                    ))}
                </section>
            )}

            {waiting === 0 && stuck.length === 0 && groups.size === 0 && (
                <p className="faint">Nothing needs you. Questions from wyco and messages from your apps arrive here.</p>
            )}

            {errors.length > 0 && (
                <details className="problems">
                    <summary>Calls that went wrong ({errors.length})</summary>
                    <p className="faint">Whoever made the call isn't told why.</p>
                    <ul>
                        {errors.slice(-10).reverse().map((e, i) => (
                            <li key={`${e.at}-${i}`}>
                                {e.app_id ? nameOf(e.app_id) : "An agent"}: <code>{e.capability_id}</code>{" "}
                                {reveal(e.message)}
                            </li>
                        ))}
                    </ul>
                </details>
            )}
            {desktopAlerts && (
                <label className="switch">
                    <input type="checkbox" role="switch" checked={desktopAlerts.on} onChange={desktopAlerts.toggle} />
                    Notify me when this tab is in the background
                </label>
            )}
        </aside>
    );
}
