import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AskReason, ConfirmationMode } from "@wyco/core";
import { runsPerCall, unitTitle } from "@wyco/core/shell";
import {
    NotPairedError,
    decideRequest,
    fetchRequests,
    fetchUnits,
    fetchViewBundle,
    pairShell,
    planUnits,
    setTurnedOff,
    setUnasked,
    startUnit,
    stopUnit,
    submitUnits,
    type UnitSummary,
    type ViewBundle,
} from "./api.js";
import { AgentsPage } from "./components/AgentsPage.js";
import { DeviceQuestionCard } from "./components/DeviceRow.js";
import { Icon } from "./components/Icon.js";
import { Inbox } from "./components/Inbox.js";
import { HistoryPage, SourcesPage } from "./components/Pages.js";
import { PopUp } from "./components/PopUp.js";
import { RequestCard } from "./components/Questions.js";
import { RemovePanel } from "./components/RemovePanel.js";
import { ReviewPanel } from "./components/ReviewPanel.js";
import {
    DEFAULT_LAYOUT,
    ResultTile,
    UnitTile,
    type TileFrameProps,
    type TileLayout,
} from "./components/Tile.js";
import { UnitPanel } from "./components/UnitPanel.js";
import { WindowNote } from "./components/WindowNote.js";
import { riskLine, riskyActions } from "./agentActions.js";
import { DEMOS, mainUnitOf, type Demo } from "./demos.js";
import { deviceQuestions, isOnlyDraft, mainOf, reviewsOf, shownDevices, stopOf, withUnits } from "./describe.js";
import { useDaemon } from "./useDaemon.js";
import { usePersisted } from "./usePersisted.js";

type PairState = "checking" | "paired" | "unpaired";

/** Redeems a one-time code from the URL fragment, which browsers never send to a server. */
async function redeemPairingLink(): Promise<void> {
    const code = new URLSearchParams(window.location.hash.slice(1)).get("pair");
    if (!code) {
        return;
    }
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

    if (pairState === "checking") {
        return null;
    }
    if (pairState === "unpaired") {
        return (
            <main className="unpaired">
                <h1>This browser isn't connected to wyco yet</h1>
                <p>
                    Run <code>pnpm shell:open</code> in the wyco folder. It opens wyco in a window of its own,
                    where an app's view can't reach the internet by itself.
                </p>
                <p>
                    To use this browser instead, run <code>pnpm shell:pair</code> and open the link it prints.
                    Each link works once, for 5 minutes.
                </p>
            </main>
        );
    }
    return <Shell onUnpaired={onUnpaired} />;
}

interface OpenView {
    /** Null while it loads for the first time. */
    bundle: ViewBundle | null;
    input: Record<string, unknown>;
}
const PAGES = ["workspace", "agents", "sources", "history"] as const;
type Page = (typeof PAGES)[number];

/** What is open over the shell. A question keeps the units as they were then. */
type OpenPanel =
    | { shows: "review"; unitId: string; review: UnitSummary[] }
    | { shows: "remove"; unitId: string; unit: UnitSummary }
    | { shows: "unit"; unitId: string };

const without = <T,>(record: Record<string, T>, key: string) =>
    Object.fromEntries(Object.entries(record).filter(([k]) => k !== key));
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

function Shell({ onUnpaired }: { onUnpaired: () => void }) {
    const [page, setPage] = useState<Page>("workspace");
    const [error, setError] = useState<string | null>(null);
    /** Only a click may set it. */
    const [panel, setPanel] = useState<OpenPanel | null>(null);
    const closePanel = useCallback(
        (unitId: string) => setPanel((p) => (p?.unitId === unitId ? null : p)),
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
    const [openDevice, setOpenDevice] = useState<string | null>(null);
    // On narrow windows it covers the workspace, so it starts closed there.
    useEffect(() => {
        if (window.innerWidth <= 1100) {
            setInboxOpen(false);
        }
    }, [setInboxOpen]);
    const [readAt, setReadAt] = usePersisted("readAt", 0);
    const [clearedAt, setClearedAt] = usePersisted<Record<string, number>>("clearedAt", {});
    const [muted, setMuted] = usePersisted<string[]>("muted", []);
    const [desktopAlerts, setDesktopAlerts] = usePersisted("desktopAlerts", false);
    const [dismissedToasts, setDismissedToasts] = useState<string[]>([]);
    const startedAt = useRef(Date.now());

    const viewsRef = useRef(views);
    viewsRef.current = views;

    const loadView = useCallback(async (unitId: string) => {
        const bundle = await fetchViewBundle(unitId);
        setViews((v) => {
            const view = v[unitId];
            // Closed while loading: stay closed. Loaded twice: don't start it again
            if (!view || (bundle && view.bundle?.key === bundle.key)) {
                return v;
            }
            return { ...v, [unitId]: { ...view, bundle } };
        });
    }, []);

    const openView = useCallback(
        async (unitId: string, input?: Record<string, unknown>, focus = true) => {
            setViews((v) => ({
                ...v,
                [unitId]: { bundle: v[unitId]?.bundle ?? null, input: input ?? v[unitId]?.input ?? {} },
            }));
            setOrder((o) => (o.includes(unitId) ? o : [...o, unitId]));
            if (focus) {
                setPage("workspace");
                setMaximized((m) => (m && m !== unitId ? null : m));
                requestAnimationFrame(() =>
                    document.getElementById(`tile-${unitId}`)?.scrollIntoView({ block: "nearest" }),
                );
            }
            // Already open: its tile follows updates, and asks before it discards anything entered
            if (viewsRef.current[unitId]?.bundle) {
                return;
            }
            try {
                await loadView(unitId);
            } catch (err) {
                setViews((v) => without(v, unitId));
                setOrder((o) => o.filter((id) => id !== unitId));
                setError(`Couldn't open this app: ${message(err)}`);
            }
        },
        [loadView, setOrder],
    );

    const daemon = useDaemon(onUnpaired, {
        onOpenUnit: (unitId, input) => void openView(unitId, input),
        onUnitInput: (unitId, input) =>
            setViews((v) => (v[unitId] ? { ...v, [unitId]: { ...v[unitId], input } } : v)),
    });
    const { units, caps, pending, agentRules, refresh } = daemon;
    const risky = useMemo(() => riskyActions(agentRules.actions), [agentRules]);
    const unitMap = useMemo(() => new Map((units ?? []).map((u) => [u.id, u])), [units]);
    const catalogue = useMemo(() => withUnits(caps, units ?? []), [caps, units]);

    // The view of a paused unit is closed. Its tile stays, and says why
    useEffect(() => {
        const isClosed = (id: string, view: OpenView) =>
            view.bundle !== null && (unitMap.get(id)?.paused_by.length ?? 0) > 0;
        setViews((v) => {
            if (!Object.entries(v).some(([id, view]) => isClosed(id, view))) {
                return v;
            }
            return Object.fromEntries(
                Object.entries(v).map(([id, view]) => [id, isClosed(id, view) ? { ...view, bundle: null } : view]),
            );
        });
    }, [unitMap]);

    // Reopen the views from last time, once the unit list is known
    const restored = useRef(false);
    useEffect(() => {
        if (!units || restored.current) {
            return;
        }
        restored.current = true;
        const known = order.filter((id) => unitMap.get(id)?.approved_manifest?.runs === "screen");
        setOrder(known);
        for (const id of known) void openView(id, unitMap.get(id)!.input, false);
    }, [units, unitMap, order, openView, setOrder]);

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
            if (req?.status === "awaiting_confirmation") {
                asker.seen = true;
            } else if (req?.status === "running") {
                settle(id, true);
            } else if (asker.seen) {
                settle(id, false);
            }
        }
    }, [pending, settle]);

    const closeTile = useCallback(
        (id: string) => {
            setOrder((o) => o.filter((x) => x !== id));
            setViews((v) => without(v, id));
            setMaximized((m) => (m === id ? null : m));
            // Nothing is left to receive the answer
            for (const r of waiting) {
                if (r.kind !== "unit_call" || r.view_id !== id) {
                    continue;
                }
                void decideRequest(r.id, "confirmation", "decline").then(refresh, () => {});
                settle(r.id, false);
            }
        },
        [refresh, setOrder, settle, waiting],
    );

    // What this browser keeps of a removed unit goes with it: another unit may get its ID later
    const listed = useRef([...order, ...Object.keys(clearedAt), ...muted]);
    useEffect(() => {
        if (!units) {
            return;
        }
        const gone = listed.current.filter((id) => !unitMap.has(id));
        listed.current = [...unitMap.keys()];
        for (const id of gone) {
            closeTile(id);
            closePanel(id);
            setLayouts((l) => without(l, id));
            setClearedAt((c) => without(c, id));
            setMuted((m) => m.filter((x) => x !== id));
        }
    }, [units, unitMap, closePanel, closeTile, setClearedAt, setLayouts, setMuted]);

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
            if (from < 0 || to < 0 || to >= o.length) {
                return o;
            }
            const next = [...o];
            next.splice(to, 0, ...next.splice(from, 1));
            return next;
        });
    const dragOver = (target: string) => {
        const moving = dragging.current;
        if (!moving || moving === target) {
            return;
        }
        setOrder((o) => {
            const from = o.indexOf(moving);
            const to = o.indexOf(target);
            if (from < 0 || to < 0) {
                return o;
            }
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
            if (!isResult) {
                return closeTile(id);
            }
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
    const reviews = useMemo(() => reviewsOf(units ?? []), [units]);
    const stops = useMemo(() => (units ?? []).flatMap(stopOf), [units]);
    const notifications = daemon.notifications.filter((n) => n.at > (clearedAt[n.unit_id] ?? 0));
    const unread = notifications.filter((n) => n.at > readAt && !muted.includes(n.unit_id));
    const devices = useMemo(() => shownDevices(daemon.devices, units ?? []), [daemon.devices, units]);
    const questions = useMemo(() => deviceQuestions(devices), [devices]);
    const questionCount = waiting.length + reviews.length + questions.length;
    const lastNoteAt = notifications[0]?.at ?? 0;

    // What is on screen in an open inbox counts as read after a moment
    useEffect(() => {
        if (!inboxOpen || lastNoteAt <= readAt) {
            return;
        }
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
    const stoppedAtStart = useRef<string[] | null>(null);
    useEffect(() => {
        if (units) {
            stoppedAtStart.current ??= stops.map(({ id }) => id);
        }
        const fresh = [
            ...stops
                .filter(({ id }) => !stoppedAtStart.current?.includes(id))
                .map((stop) => ({ ...stop, at: Date.now() })),
            ...waiting.map((r) => ({ id: `${r.id}:${r.status}`, at: r.created_at, text: "wyco is waiting for your answer" })),
            ...questions.map(({ id, since }) => ({ id, at: since, text: "wyco is waiting for your answer" })),
            ...unread
                .filter((n) => n.level !== "info")
                .map((n) => ({ id: n.id, at: n.at, text: `New message from ${unitTitle(n.unit_id)}` })),
        ].filter((x) => x.at > startedAt.current && !announced.current.has(x.id));
        for (const x of fresh) announced.current.add(x.id);
        if (fresh.length === 0 || !desktopAlerts || !document.hidden) {
            return;
        }
        if (!("Notification" in window) || Notification.permission !== "granted") {
            return;
        }
        const note = new Notification("wyco", { body: fresh[0]!.text, tag: "wyco" });
        note.onclick = () => window.focus();
    }, [units, stops, waiting, questions, unread, desktopAlerts]);

    const toggleDesktopAlerts = async () => {
        if (desktopAlerts) {
            return setDesktopAlerts(false);
        }
        const permission = await Notification.requestPermission();
        if (permission === "granted") {
            setDesktopAlerts(true);
        } else {
            setError("Your browser is blocking notifications for this page. You can change that in its site settings.");
        }
    };

    // Both appear only while the inbox is hidden; the inbox itself already shows everything
    // The user has usually just asked the agent for it, so it goes first
    const switching = inboxOpen ? undefined : waiting.find(({ kind }) => kind === "switch");
    const question = inboxOpen || switching ? undefined : questions[0];
    const toast =
        !inboxOpen &&
        !switching &&
        !question &&
        unread.find(
            (n) => n.level !== "info" && n.at > startedAt.current && !dismissedToasts.includes(n.id),
        );
    const toastId = toast ? toast.id : null;
    const toastLevel = toast ? toast.level : null;
    useEffect(() => {
        if (!toastId || toastLevel === "alert") {
            return; // alerts stay until answered
        }
        const timer = setTimeout(() => setDismissedToasts((d) => [...d, toastId]), 7000);
        return () => clearTimeout(timer);
    }, [toastId, toastLevel]);

    // --- Actions -------------------------------------------------------------------------------
    const reviewFor = (unitId: string) => reviews.find((r) => r.some(({ id }) => id === unitId));
    const usersOf = (unitId: string) =>
        (units ?? []).filter(({ approved_manifest: approved, manifest }) => unitId in (approved ?? manifest).uses);
    const openReview = (unitId: string) => {
        const review = reviewFor(unitId);
        setPanel(review ? { shows: "review", unitId: mainOf(review).id, review } : null);
    };
    const showDevice = (source: string) => {
        setInboxOpen(true);
        setOpenDevice(source);
        requestAnimationFrame(() => document.getElementById(`device-${source}`)?.scrollIntoView({ block: "nearest" }));
    };

    const openUnit = (unit: UnitSummary) => {
        if (unit.approved_manifest?.runs === "screen") {
            // The tile of one that is paused says why, and leads to the review
            void openView(unit.id, views[unit.id]?.input ?? unit.input);
        } else if (!unit.approved_manifest && reviewFor(unit.id)) {
            openReview(unit.id);
        } else {
            setPanel({ shows: "unit", unitId: unit.id });
        }
    };
    const switchUnit = async ({ id, switched_on: isOn }: UnitSummary) => {
        setError(null);
        try {
            await (isOn ? stopUnit(id) : startUnit(id));
        } catch (err) {
            setError(message(err));
        }
        await refresh();
    };
    const change = async (saved: Promise<void>) => {
        setError(null);
        try {
            await saved;
        } catch (err) {
            setError(message(err));
        }
        await refresh();
    };
    const addDemo = async (demo: Demo) => {
        setError(null);
        const ids = Object.keys(demo);
        try {
            await planUnits(Object.fromEntries(ids.map((id) => [id, demo[id]!.manifest])));
            await submitUnits(Object.fromEntries(ids.map((id) => [id, demo[id]!.source])));
            await refresh();
            const added = reviewsOf(await fetchUnits()).find((r) => r.some(({ id }) => ids.includes(id)));
            // The user may have opened another panel in the meantime
            if (added) {
                setPanel((p) => p ?? { shows: "review", unitId: mainOf(added).id, review: added });
            }
        } catch (err) {
            setError(`Couldn't add the example: ${message(err)}`);
        }
    };
    const demos = DEMOS.filter(
        (demo) =>
            !Object.keys(demo).some((id) => unitMap.has(id)) &&
            Object.values(demo).every(({ manifest }) =>
                Object.keys(manifest.uses).every((id) => caps.has(id) || id in demo),
            ),
    );
    const emptyWorkspace = viewIds.length === 0 && results.length === 0;

    return (
        <div className="shell" data-inbox={inboxOpen} data-risky={risky.length > 0}>
            <nav className="rail" aria-label="Apps">
                <div className="brand">wyco</div>
                <ul className="units">
                    {(units ?? []).map((unit) => {
                        const title = unitTitle(unit.id);
                        const isPaused = unit.paused_by.length > 0;
                        const isBlocked = unit.blocked.length > 0;
                        const needsReview = unit.decided_with.length > 0 && !isPaused;
                        const count = unread.filter((n) => n.unit_id === unit.id).length;
                        const hasSwitch =
                            unit.approved_manifest?.runs === "background" &&
                            !runsPerCall(unit.approved_manifest) &&
                            !isPaused &&
                            !needsReview;
                        return (
                            <li key={unit.id}>
                                <button
                                    type="button"
                                    aria-current={page === "workspace" && Boolean(views[unit.id])}
                                    onClick={() => openUnit(unit)}
                                >
                                    <span className="unit-name">{title}</span>
                                    {isOnlyDraft(unit) && <span className="faint">Draft</span>}
                                    {isPaused && <span className="stopped">Paused</span>}
                                    {isBlocked && <span className="bad">Blocked</span>}
                                    {!isPaused && !isBlocked && unit.problems > 0 && <span className="bad">Problem</span>}
                                    {!isPaused && !needsReview && count > 0 && <span className="count" aria-label={`${count} new`}>{count}</span>}
                                    {unit.running && !unit.switched_on && (
                                        <span className="running" title="Running while something uses it" />
                                    )}
                                </button>
                                {needsReview && (
                                    <button
                                        type="button"
                                        className="needs-you"
                                        aria-label={`Review ${title}`}
                                        onClick={() => openReview(unit.id)}
                                    >
                                        Review
                                    </button>
                                )}
                                {hasSwitch && (
                                    <label className="switch" title="Keep it running in the background">
                                        <input
                                            type="checkbox"
                                            role="switch"
                                            aria-label={`Keep ${title} running`}
                                            checked={unit.switched_on}
                                            onChange={() => void switchUnit(unit)}
                                        />
                                    </label>
                                )}
                                <button
                                    type="button"
                                    className="icon-button remove"
                                    title="Remove"
                                    aria-label={`Remove ${title}`}
                                    onClick={() => setPanel({ shows: "remove", unitId: unit.id, unit })}
                                >
                                    <Icon name="remove" />
                                </button>
                            </li>
                        );
                    })}
                </ul>
                {demos.length > 0 && (
                    <ul className="examples">
                        {demos.map((demo) => (
                            <li key={mainUnitOf(demo)}>
                                <button type="button" className="link" onClick={() => void addDemo(demo)}>
                                    Try the {unitTitle(mainUnitOf(demo))} example
                                </button>
                            </li>
                        ))}
                    </ul>
                )}
                <WindowNote isOffline={daemon.offline} />
                <ul className="places">
                    {PAGES.map((p) => (
                        <li key={p}>
                            <button type="button" aria-current={page === p ? "page" : undefined} onClick={() => setPage(p)}>
                                {p[0]!.toUpperCase() + p.slice(1)}
                                {p === "sources" && daemon.sources.some((s) => s.error || s.stopped) && (
                                    <span className="bad">Problem</span>
                                )}
                                {p === "agents" && risky.length > 0 && (
                                    <span className="bad">{riskLine(risky)}</span>
                                )}
                            </button>
                        </li>
                    ))}
                </ul>
            </nav>

            <main className="main">
                <button
                    type="button"
                    className="inbox-button"
                    data-waiting={questionCount > 0}
                    data-open={inboxOpen}
                    onClick={() => setInboxOpen(true)}
                >
                    <Icon name="inbox" />
                    {questionCount > 0
                        ? `${questionCount} waiting for you`
                        : unread.length > 0
                          ? `${unread.length} new`
                          : "Inbox"}
                </button>
                {daemon.offline && (
                    <p className="banner" role="alert">
                        wyco isn't responding. What you see may be out of date. Trying again…
                    </p>
                )}
                {daemon.outdated && !daemon.offline && (
                    <p className="banner" role="alert">
                        wyco was updated. Until you reload this page, apps may not work properly.
                        <button type="button" className="link" onClick={() => window.location.reload()}>
                            Reload
                        </button>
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
                    <SourcesPage
                        sources={daemon.sources}
                        caps={caps}
                        denied={agentRules.denied}
                        attestation={daemon.attestation}
                    />
                )}
                {page === "agents" && (
                    <AgentsPage actions={agentRules.actions} catalogue={catalogue} onChanged={() => void refresh()} />
                )}
                {page === "history" && <HistoryPage units={units ?? []} caps={catalogue} />}

                {/* Hidden rather than removed, so views keep running while another page is shown */}
                <div className="workspace" hidden={page !== "workspace"}>
                    {units && emptyWorkspace && (
                        <div className="empty">
                            <h1>{units.length > 0 ? "Open an app to start" : "Ask your agent to build something"}</h1>
                            <p>
                                {units.length > 0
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
                            const unit = unitMap.get(id);
                            const view = views[id];
                            if (!unit || !view) {
                                return null;
                            }
                            return (
                                <UnitTile
                                    key={id}
                                    unit={unit}
                                    bundle={view.bundle}
                                    input={view.input}
                                    catalogue={catalogue}
                                    devices={devices}
                                    frame={frameFor(id)}
                                    asks={waiting.filter((r) => r.kind === "unit_call" && r.view_id === id)}
                                    onDecided={(requestId, ok) => {
                                        settle(requestId, ok);
                                        void refresh();
                                    }}
                                    onRequestConfirmation={onRequestConfirmation}
                                    onReload={() => loadView(id)}
                                    onUnasked={(unasked) => change(setUnasked(unit, unasked))}
                                    onTurnedOff={(ids) => change(setTurnedOff(unit, ids))}
                                    onReview={() => openReview(id)}
                                    onShowDevice={showDevice}
                                />
                            );
                        })}
                    </div>
                </div>
            </main>

            {inboxOpen && (
                <Inbox
                    risky={risky}
                    devices={devices}
                    openDevice={openDevice}
                    onToggleDevice={(source) => setOpenDevice(source === openDevice ? null : source)}
                    requests={waiting}
                    reviews={reviews}
                    errors={pending.errors}
                    notifications={notifications}
                    units={unitMap}
                    caps={catalogue}
                    readAt={readAt}
                    muted={muted}
                    onReview={(id) => {
                        openReview(id);
                        if (window.innerWidth <= 1100) {
                            setInboxOpen(false);
                        }
                    }}
                    onShowUnit={(id) => {
                        const unit = unitMap.get(id);
                        if (unit) {
                            openUnit(unit);
                        }
                        if (window.innerWidth <= 1100) {
                            setInboxOpen(false);
                        }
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

            {panel?.shows === "remove" && (
                <RemovePanel
                    key={panel.unitId}
                    unit={panel.unit}
                    users={usersOf(panel.unitId)}
                    onClose={() => closePanel(panel.unitId)}
                    onDone={async (name, filesDeleted) => {
                        closePanel(panel.unitId);
                        if (!filesDeleted) {
                            setError(`${name} is removed, but some of its files couldn't be deleted. wyco tries again when it starts.`);
                        }
                        await refresh();
                    }}
                />
            )}
            {panel?.shows === "review" && (
                <ReviewPanel
                    key={panel.unitId}
                    opened={panel.review}
                    latest={reviewFor(panel.unitId)}
                    catalogue={catalogue}
                    devices={daemon.devices}
                    onClose={() => closePanel(panel.unitId)}
                    onDone={async (view) => {
                        closePanel(panel.unitId);
                        await refresh();
                        if (view) {
                            await openView(view.id, view.input);
                        }
                    }}
                />
            )}
            {panel?.shows === "unit" && unitMap.has(panel.unitId) && (
                <UnitPanel
                    key={panel.unitId}
                    unit={unitMap.get(panel.unitId)!}
                    users={usersOf(panel.unitId)}
                    catalogue={catalogue}
                    devices={devices}
                    onSwitch={() => void switchUnit(unitMap.get(panel.unitId)!)}
                    onUnasked={(unasked) => change(setUnasked(unitMap.get(panel.unitId)!, unasked))}
                    onTurnedOff={(ids) => change(setTurnedOff(unitMap.get(panel.unitId)!, ids))}
                    onReview={() => openReview(panel.unitId)}
                    onShowDevice={(source) => {
                        closePanel(panel.unitId);
                        showDevice(source);
                    }}
                    onClose={() => closePanel(panel.unitId)}
                />
            )}

            {switching && (
                <PopUp key={switching.id}>
                    <RequestCard
                        req={switching}
                        caps={catalogue}
                        unitName={unitTitle(switching.target)}
                        onDecided={() => void refresh()}
                    />
                </PopUp>
            )}
            {question && (
                <PopUp key={question.id}>
                    <DeviceQuestionCard question={question} onDecided={() => void refresh()} />
                </PopUp>
            )}
            {toast && (
                <div className="toast" data-level={toast.level} role="status">
                    <button type="button" className="toast-text" onClick={() => setInboxOpen(true)}>
                        <strong>{unitTitle(toast.unit_id)}</strong>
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
