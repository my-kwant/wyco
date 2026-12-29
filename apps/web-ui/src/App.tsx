import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ConfirmationMode } from "@wyco/core";
import {
    NotPairedError,
    decideRequest,
    fetchApps,
    fetchRequests,
    fetchViewBundle,
    pairShell,
    planApp,
    submitAppSource,
    type AppSummary,
    type ViewBundle,
} from "./api.js";
import { Icon } from "./components/Icon.js";
import { Inbox } from "./components/Inbox.js";
import { HistoryPage, SourcesPage } from "./components/Pages.js";
import { RemovePanel } from "./components/RemovePanel.js";
import { ReviewPanel } from "./components/ReviewPanel.js";
import {
    AppTile,
    DEFAULT_LAYOUT,
    ResultTile,
    type TileFrameProps,
    type TileLayout,
} from "./components/Tile.js";
import { DEMOS, type Demo } from "./demos.js";
import { whyClosed } from "./describe.js";
import { useDaemon } from "./useDaemon.js";
import { usePersisted } from "./usePersisted.js";

type PairState = "checking" | "paired" | "unpaired";

/** Redeems a one-time code from the URL fragment, which browsers never send to a server. */
async function redeemPairingLink(): Promise<void> {
    const code = new URLSearchParams(window.location.hash.slice(1)).get("pair");
    if (!code) return;
    window.history.replaceState(null, "", window.location.pathname);
    await pairShell(code);
}
let pairing: Promise<void> | null = null;

export default function App() {
    const [pairState, setPairState] = useState<PairState>("checking");
    const onUnpaired = useCallback(() => setPairState("unpaired"), []);

    useEffect(() => {
        const check = async () => {
            // Shared so React StrictMode's double effect does not spend the code twice
            pairing ??= redeemPairingLink();
            await pairing.catch(() => {});
            try {
                await fetchRequests();
                setPairState("paired");
            } catch (err) {
                setPairState(err instanceof NotPairedError ? "unpaired" : "paired");
            }
        };
        const onHashChange = () => {
            pairing = null;
            void check();
        };
        void check();
        window.addEventListener("hashchange", onHashChange);
        return () => window.removeEventListener("hashchange", onHashChange);
    }, []);

    if (pairState === "checking") return null;
    if (pairState === "unpaired") {
        return (
            <main className="unpaired">
                <h1>This browser isn't connected to wyco yet</h1>
                <p>
                    Run <code>pnpm shell:pair</code> in the wyco folder and open the link it prints. Each
                    link works once, for 5 minutes.
                </p>
            </main>
        );
    }
    return <Shell onUnpaired={onUnpaired} />;
}

interface OpenView {
    /** Null while it loads for the first time. */
    bundle: ViewBundle | null;
    props: Record<string, unknown>;
}
type Page = "workspace" | "sources" | "history";

const without = <T,>(record: Record<string, T>, key: string) =>
    Object.fromEntries(Object.entries(record).filter(([k]) => k !== key));
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

function Shell({ onUnpaired }: { onUnpaired: () => void }) {
    const [page, setPage] = useState<Page>("workspace");
    const [error, setError] = useState<string | null>(null);
    /** What the open panel asks, and the app as it was then. Only a click may set it. */
    const [panel, setPanel] = useState<{ asks: "review" | "remove"; app: AppSummary } | null>(null);
    const closePanel = useCallback(
        (appId: string) => setPanel((p) => (p?.app.id === appId ? null : p)),
        [],
    );

    // Workspace: `order` holds the ids of every tile, in display order
    const [order, setOrder] = usePersisted<string[]>("order", []);
    const [layouts, setLayouts] = usePersisted<Record<string, TileLayout>>("layouts", {});
    const [views, setViews] = useState<Record<string, OpenView>>({});
    const [maximized, setMaximized] = useState<string | null>(null);
    const [closedResults, setClosedResults] = useState<string[]>([]);
    const dragging = useRef<string | null>(null);
    const [isDragging, setIsDragging] = useState(false);

    // Inbox
    const [inboxOpen, setInboxOpen] = usePersisted("inbox", window.innerWidth > 1100);
    // On narrow windows it covers the workspace, so it starts closed there.
    useEffect(() => {
        if (window.innerWidth <= 1100) setInboxOpen(false);
    }, [setInboxOpen]);
    const [readAt, setReadAt] = usePersisted("readAt", 0);
    const [clearedAt, setClearedAt] = usePersisted<Record<string, number>>("clearedAt", {});
    const [muted, setMuted] = usePersisted<string[]>("muted", []);
    const [desktopAlerts, setDesktopAlerts] = usePersisted("desktopAlerts", false);
    const [dismissedToasts, setDismissedToasts] = useState<string[]>([]);
    const startedAt = useRef(Date.now());

    const viewsRef = useRef(views);
    viewsRef.current = views;

    const loadView = useCallback(async (appId: string) => {
        const bundle = await fetchViewBundle(appId);
        setViews((v) => {
            const view = v[appId];
            // Closed while loading: stay closed. Loaded twice: don't start it again
            if (!view || (bundle && view.bundle?.key === bundle.key)) {
                return v;
            }
            return { ...v, [appId]: { ...view, bundle } };
        });
    }, []);

    const openView = useCallback(
        async (appId: string, props?: Record<string, unknown>, focus = true) => {
            setViews((v) => ({
                ...v,
                [appId]: { bundle: v[appId]?.bundle ?? null, props: props ?? v[appId]?.props ?? {} },
            }));
            setOrder((o) => (o.includes(appId) ? o : [...o, appId]));
            if (focus) {
                setPage("workspace");
                setMaximized((m) => (m && m !== appId ? null : m));
                requestAnimationFrame(() =>
                    document.getElementById(`tile-${appId}`)?.scrollIntoView({ block: "nearest" }),
                );
            }
            // Already open: its tile follows updates, and asks before it discards anything entered
            if (viewsRef.current[appId]?.bundle) {
                return;
            }
            try {
                await loadView(appId);
            } catch (err) {
                setViews((v) => without(v, appId));
                setOrder((o) => o.filter((id) => id !== appId));
                setError(`Couldn't open this app: ${message(err)}`);
            }
        },
        [loadView, setOrder],
    );

    const daemon = useDaemon(onUnpaired, {
        onOpenApp: (appId, props) => void openView(appId, props),
        onAppProps: (appId, props) =>
            setViews((v) => (v[appId] ? { ...v, [appId]: { ...v[appId], props } } : v)),
    });
    const { apps, caps, pending, refresh } = daemon;
    const appMap = useMemo(() => new Map((apps ?? []).map((a) => [a.id, a])), [apps]);
    const nameOf = useCallback((id: string) => appMap.get(id)?.manifest.name ?? id, [appMap]);

    // The view of a paused app is closed. Its tile stays, and says why
    useEffect(() => {
        const isClosed = (id: string, view: OpenView) =>
            view.bundle !== null && (appMap.get(id)?.paused_by.length ?? 0) > 0;
        setViews((v) => {
            if (!Object.entries(v).some(([id, view]) => isClosed(id, view))) {
                return v;
            }
            return Object.fromEntries(
                Object.entries(v).map(([id, view]) => [id, isClosed(id, view) ? { ...view, bundle: null } : view]),
            );
        });
    }, [appMap]);

    // Reopen the views from last time, once the app list is known
    const restored = useRef(false);
    useEffect(() => {
        if (!apps || restored.current) return;
        restored.current = true;
        const known = order.filter((id) => appMap.get(id)?.frozen && appMap.get(id)?.has_view_bundle);
        setOrder(known);
        for (const id of known) void openView(id, appMap.get(id)!.props, false);
    }, [apps, appMap, order, openView, setOrder]);

    // --- Questions from open views -----------------------------------------------------------
    const waiting = useMemo(
        () =>
            pending.requests.filter(
                (r) => r.status === "awaiting_confirmation" || r.status === "awaiting_release",
            ),
        [pending],
    );
    const askers = useRef(new Map<string, { resolve: (ok: boolean) => void; seen: boolean }>());
    const settle = useCallback((id: string, ok: boolean) => {
        askers.current.get(id)?.resolve(ok);
        askers.current.delete(id);
    }, []);

    const onRequestConfirmation = useCallback(
        (_app: string, _cap: string, _input: unknown, _required: ConfirmationMode, id: string) =>
            new Promise<boolean>((resolve) => {
                askers.current.set(id, { resolve, seen: false });
                void refresh();
            }),
        [refresh],
    );

    // A question that expired, or was declined elsewhere, is answered no
    useEffect(() => {
        const byId = new Map(pending.requests.map((r) => [r.id, r]));
        for (const [id, asker] of askers.current) {
            const req = byId.get(id);
            if (req?.status === "awaiting_confirmation") asker.seen = true;
            else if (req?.status === "running") settle(id, true);
            else if (asker.seen) settle(id, false);
        }
    }, [pending, settle]);

    const closeTile = useCallback(
        (id: string) => {
            setOrder((o) => o.filter((x) => x !== id));
            setViews((v) => without(v, id));
            setMaximized((m) => (m === id ? null : m));
            // Nothing is left to receive the answer
            for (const r of waiting) {
                if (r.kind !== "app_call" || r.actor_id !== id) continue;
                void decideRequest(r.id, "confirmation", "decline").then(refresh, () => {});
                settle(r.id, false);
            }
        },
        [refresh, setOrder, settle, waiting],
    );

    // What this browser keeps of a removed app goes with it: another app may get its ID later
    const listed = useRef([...order, ...Object.keys(clearedAt), ...muted]);
    useEffect(() => {
        if (!apps) return;
        const gone = listed.current.filter((id) => !appMap.has(id));
        listed.current = [...appMap.keys()];
        for (const id of gone) {
            closeTile(id);
            closePanel(id);
            setLayouts((l) => without(l, id));
            setClearedAt((c) => without(c, id));
            setMuted((m) => m.filter((x) => x !== id));
        }
    }, [apps, appMap, closePanel, closeTile, setClearedAt, setLayouts, setMuted]);

    // --- Tiles -------------------------------------------------------------------------------
    const results = daemon.results
        .filter((r) => !closedResults.includes(r.id))
        .slice(-4)
        .reverse();
    const viewIds = Object.keys(views);

    const move = (id: string, delta: -1 | 1) =>
        setOrder((o) => {
            const from = o.indexOf(id);
            const to = from + delta;
            if (from < 0 || to < 0 || to >= o.length) return o;
            const next = [...o];
            next.splice(to, 0, ...next.splice(from, 1));
            return next;
        });
    const dragOver = (target: string) => {
        const moving = dragging.current;
        if (!moving || moving === target) return;
        setOrder((o) => {
            const from = o.indexOf(moving);
            const to = o.indexOf(target);
            if (from < 0 || to < 0) return o;
            const next = [...o];
            next.splice(to, 0, ...next.splice(from, 1));
            return next;
        });
    };

    const frameFor = (id: string, isResult = false): TileFrameProps => ({
        id,
        // Results sit before the views and keep their own order
        order: isResult ? results.findIndex((r) => r.id === id) : 10 + order.indexOf(id),
        layout: layouts[id] ?? DEFAULT_LAYOUT,
        maximized: maximized === id,
        onLayout: (l) => setLayouts((prev) => ({ ...prev, [id]: l })),
        onMaximize: () => setMaximized((m) => (m === id ? null : id)),
        onClose: () => {
            if (!isResult) return closeTile(id);
            setClosedResults((c) => [...c, id]);
            setLayouts((l) => without(l, id));
            setMaximized((m) => (m === id ? null : m));
        },
        onMove: (delta) => move(id, delta),
        onDragStart: () => {
            dragging.current = id;
            setIsDragging(true);
        },
        onDragOver: () => dragOver(id),
        onDragEnd: () => {
            dragging.current = null;
            setIsDragging(false);
        },
    });

    // --- Inbox and notifications ---------------------------------------------------------------
    const reviews = (apps ?? []).filter((a) => a.requires_reapproval);
    const paused = useMemo(() => (apps ?? []).filter((a) => a.paused_by.length > 0), [apps]);
    const notifications = daemon.notifications.filter((n) => n.at > (clearedAt[n.app_id] ?? 0));
    const unread = notifications.filter((n) => n.at > readAt && !muted.includes(n.app_id));
    const questionCount = waiting.length + reviews.length;
    const lastNoteAt = notifications[0]?.at ?? 0;

    // What is on screen in an open inbox counts as read after a moment
    useEffect(() => {
        if (!inboxOpen || lastNoteAt <= readAt) return;
        const mark = () => !document.hidden && setReadAt(lastNoteAt);
        const timer = setTimeout(mark, 4000);
        document.addEventListener("visibilitychange", mark);
        return () => {
            clearTimeout(timer);
            document.removeEventListener("visibilitychange", mark);
        };
    }, [inboxOpen, lastNoteAt, readAt, setReadAt]);

    useEffect(() => {
        const count = questionCount + (unread.length > 0 ? 1 : 0);
        document.title = count > 0 ? `(${count}) wyco` : "wyco";
    }, [questionCount, unread.length]);

    // Outside this tab: say who, never what, because it may show on a lock screen
    const announced = useRef(new Set<string>());
    const pausedAtStart = useRef<string[] | null>(null);
    useEffect(() => {
        const pauses = paused.map((a) => ({ id: `${a.id}:${a.paused_by.join()}`, name: a.manifest.name }));
        if (apps) pausedAtStart.current ??= pauses.map(({ id }) => id);
        const fresh = [
            ...pauses
                .filter(({ id }) => !pausedAtStart.current?.includes(id))
                .map(({ id, name }) => ({ id, at: Date.now(), text: `${name} is paused` })),
            ...waiting.map((r) => ({ id: `${r.id}:${r.status}`, at: r.created_at, text: "wyco is waiting for your answer" })),
            ...unread
                .filter((n) => n.level !== "info")
                .map((n) => ({ id: n.id, at: n.at, text: `New message from ${nameOf(n.app_id)}` })),
        ].filter((x) => x.at > startedAt.current && !announced.current.has(x.id));
        for (const x of fresh) announced.current.add(x.id);
        if (fresh.length === 0 || !desktopAlerts || !document.hidden) return;
        if (!("Notification" in window) || Notification.permission !== "granted") return;
        const note = new Notification("wyco", { body: fresh[0]!.text, tag: "wyco" });
        note.onclick = () => window.focus();
    }, [apps, paused, waiting, unread, desktopAlerts, nameOf]);

    const toggleDesktopAlerts = async () => {
        if (desktopAlerts) return setDesktopAlerts(false);
        const permission = await Notification.requestPermission();
        if (permission === "granted") setDesktopAlerts(true);
        else setError("Your browser is blocking notifications for this page. You can change that in its site settings.");
    };

    // Toasts appear only while the inbox is hidden; the inbox itself already shows everything
    const toast =
        !inboxOpen &&
        unread.find(
            (n) => n.level !== "info" && n.at > startedAt.current && !dismissedToasts.includes(n.id),
        );
    const toastId = toast ? toast.id : null;
    const toastLevel = toast ? toast.level : null;
    useEffect(() => {
        if (!toastId || toastLevel === "alert") return; // alerts stay until answered
        const timer = setTimeout(() => setDismissedToasts((d) => [...d, toastId]), 7000);
        return () => clearTimeout(timer);
    }, [toastId, toastLevel]);

    // --- Actions -------------------------------------------------------------------------------
    const review = (appId: string) => {
        const app = reviews.find(({ id }) => id === appId);
        setPanel(app ? { asks: "review", app } : null);
    };
    const openApp = (app: AppSummary) => {
        const isPaused = app.paused_by.length > 0;
        if (isPaused && app.has_view_bundle) {
            // Its tile says why, and leads to the review
            void openView(app.id);
        } else if (app.view_key) {
            void openView(app.id, views[app.id]?.props ?? app.props);
        } else if (app.requires_reapproval) {
            review(app.id);
        } else if (!app.frozen || isPaused) {
            setError(whyClosed(app));
        }
    };
    const addDemo = async (demo: Demo) => {
        setError(null);
        try {
            await planApp(demo.manifest);
            await submitAppSource(demo.manifest.id, demo.source);
            await refresh();
            const added = (await fetchApps()).find(({ id }) => id === demo.manifest.id);
            // The user may have opened another panel in the meantime
            if (added?.requires_reapproval) setPanel((p) => p ?? { asks: "review", app: added });
        } catch (err) {
            setError(`Couldn't add the example: ${message(err)}`);
        }
    };
    const demos = DEMOS.filter(
        (d) => !appMap.has(d.manifest.id) && d.manifest.capabilities.every((c) => caps.has(c.id)),
    );
    const emptyWorkspace = viewIds.length === 0 && results.length === 0;

    return (
        <div className="shell" data-inbox={inboxOpen}>
            <nav className="rail" aria-label="Apps">
                <div className="brand">wyco</div>
                <ul className="apps">
                    {(apps ?? []).map((app) => {
                        const isPaused = app.paused_by.length > 0;
                        const needsReview = app.requires_reapproval && !isPaused;
                        const count = unread.filter((n) => n.app_id === app.id).length;
                        return (
                            <li key={app.id}>
                                <button
                                    type="button"
                                    aria-current={page === "workspace" && Boolean(views[app.id])}
                                    onClick={() => openApp(app)}
                                >
                                    <span className="app-name">{app.manifest.name}</span>
                                    {isPaused && <span className="stopped">Paused</span>}
                                    {!isPaused && !needsReview && count > 0 && <span className="count" aria-label={`${count} new`}>{count}</span>}
                                    {app.watcher_running && <span className="running" title="Running in the background" />}
                                </button>
                                {needsReview && (
                                    <button
                                        type="button"
                                        className="needs-you"
                                        aria-label={`Review ${app.manifest.name}`}
                                        onClick={() => review(app.id)}
                                    >
                                        Review
                                    </button>
                                )}
                                <button
                                    type="button"
                                    className="icon-button remove"
                                    title="Remove"
                                    aria-label={`Remove ${app.manifest.name}`}
                                    onClick={() => setPanel({ asks: "remove", app })}
                                >
                                    <Icon name="remove" />
                                </button>
                            </li>
                        );
                    })}
                </ul>
                {demos.length > 0 && (
                    <ul className="examples">
                        {demos.map((d) => (
                            <li key={d.manifest.id}>
                                <button type="button" className="link" onClick={() => void addDemo(d)}>
                                    Try the {d.manifest.name} example
                                </button>
                            </li>
                        ))}
                    </ul>
                )}
                <ul className="places">
                    {(["workspace", "sources", "history"] as const).map((p) => (
                        <li key={p}>
                            <button type="button" aria-current={page === p ? "page" : undefined} onClick={() => setPage(p)}>
                                {p[0]!.toUpperCase() + p.slice(1)}
                                {p === "sources" && daemon.sources.some((s) => s.error || s.stopped) && (
                                    <span className="bad">Problem</span>
                                )}
                            </button>
                        </li>
                    ))}
                </ul>
            </nav>

            <main className="main">
                {!inboxOpen && (
                    <button type="button" className="inbox-button" data-waiting={questionCount > 0} onClick={() => setInboxOpen(true)}>
                        <Icon name="inbox" />
                        {questionCount > 0
                            ? `${questionCount} waiting for you`
                            : unread.length > 0
                              ? `${unread.length} new`
                              : "Inbox"}
                    </button>
                )}
                {daemon.offline && (
                    <p className="banner" role="alert">
                        wyco isn't responding. What you see may be out of date. Trying again…
                    </p>
                )}
                {error && (
                    <p className="banner" role="alert">
                        {error}
                        <button type="button" className="icon-button" aria-label="Dismiss" onClick={() => setError(null)}>
                            <Icon name="close" />
                        </button>
                    </p>
                )}

                {page === "sources" && (
                    <SourcesPage sources={daemon.sources} caps={caps} access={pending.agent_access} attestation={daemon.attestation} />
                )}
                {page === "history" && <HistoryPage apps={apps ?? []} caps={caps} />}

                {/* Hidden rather than removed, so views keep running while another page is shown */}
                <div className="workspace" hidden={page !== "workspace"}>
                    {apps && emptyWorkspace && (
                        <div className="empty">
                            <h1>{apps.length > 0 ? "Open an app to start" : "Ask your agent to build something"}</h1>
                            <p>
                                {apps.length > 0
                                    ? "Open several at once, drag them by the title and resize them from the corner."
                                    : "Describe a small tool you'd use. The agent builds it, you decide what it can reach, and it opens here. The agent never sees your data unless you hand it over."}
                            </p>
                        </div>
                    )}
                    <div className="canvas" data-max={maximized !== null || undefined} data-dragging={isDragging || undefined}>
                        {results.map((r) => (
                            <ResultTile key={r.id} entry={r} cap={caps.get(r.capability_id)} frame={frameFor(r.id, true)} />
                        ))}
                        {viewIds.map((id) => {
                            const app = appMap.get(id);
                            const view = views[id];
                            if (!app || !view) return null;
                            return (
                                <AppTile
                                    key={id}
                                    app={app}
                                    bundle={view.bundle}
                                    props={view.props}
                                    catalogue={caps}
                                    frame={frameFor(id)}
                                    asks={waiting.filter((r) => r.kind === "app_call" && r.actor_id === id)}
                                    onDecided={(requestId, ok) => {
                                        settle(requestId, ok);
                                        void refresh();
                                    }}
                                    onRequestConfirmation={onRequestConfirmation}
                                    onNotify={daemon.addViewNote}
                                    onChanged={refresh}
                                    onReload={() => loadView(id)}
                                    onReview={() => review(id)}
                                />
                            );
                        })}
                    </div>
                </div>
            </main>

            {inboxOpen && (
                <Inbox
                    requests={waiting}
                    reviews={reviews}
                    errors={pending.errors}
                    notifications={notifications}
                    apps={appMap}
                    caps={caps}
                    readAt={readAt}
                    muted={muted}
                    onReview={(id) => {
                        review(id);
                        if (window.innerWidth <= 1100) setInboxOpen(false);
                    }}
                    onShowApp={(id) => {
                        const app = appMap.get(id);
                        if (app && app.paused_by.length > 0) openApp(app);
                        else if (app?.frozen) void openView(id, views[id]?.props ?? app.props);
                        if (window.innerWidth <= 1100) setInboxOpen(false);
                    }}
                    onDecided={() => void refresh()}
                    onClear={(ids) => {
                        const now = Date.now();
                        setClearedAt((c) => ({ ...c, ...Object.fromEntries(ids.map((id) => [id, now])) }));
                    }}
                    onMute={(id) => setMuted((m) => (m.includes(id) ? m.filter((x) => x !== id) : [...m, id]))}
                    onClose={() => setInboxOpen(false)}
                    desktopAlerts={
                        "Notification" in window
                            ? { on: desktopAlerts, toggle: () => void toggleDesktopAlerts() }
                            : null
                    }
                />
            )}

            {panel?.asks === "remove" && (
                <RemovePanel
                    key={panel.app.id}
                    app={panel.app}
                    onClose={() => closePanel(panel.app.id)}
                    onDone={async (name, filesDeleted) => {
                        closePanel(panel.app.id);
                        if (!filesDeleted) {
                            setError(`${name} is removed, but some of its files couldn't be deleted. wyco tries again when it starts.`);
                        }
                        await refresh();
                    }}
                />
            )}
            {panel?.asks === "review" && (
                <ReviewPanel
                    key={panel.app.id}
                    opened={panel.app}
                    latest={reviews.find(({ id }) => id === panel.app.id)}
                    caps={caps}
                    onClose={() => closePanel(panel.app.id)}
                    onDone={async ({ id, props }, open) => {
                        closePanel(id);
                        await refresh();
                        if (open) await openView(id, props);
                    }}
                />
            )}

            {toast && (
                <div className="toast" data-level={toast.level} role="status">
                    <button type="button" className="toast-text" onClick={() => setInboxOpen(true)}>
                        <strong>{nameOf(toast.app_id)}</strong>
                        {toast.message}
                    </button>
                    <button
                        type="button"
                        className="icon-button"
                        aria-label="Dismiss"
                        onClick={() => setDismissedToasts((d) => [...d, ...unread.map((n) => n.id)])}
                    >
                        <Icon name="close" />
                    </button>
                </div>
            )}
        </div>
    );
}
