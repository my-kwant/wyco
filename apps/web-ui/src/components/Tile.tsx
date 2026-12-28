import type { ApprovalRequest, CapabilityDescriptor, ConfirmationMode } from "@wyco/core";
import {
    DEFAULT_TILE_SPAN,
    MAX_AUTO_TILE_HEIGHT,
    MAX_TILE_HEIGHT,
    MIN_TILE_HEIGHT,
    MIN_TILE_SPAN,
    SHELL_FRAME,
    WORKSPACE_COLUMNS,
} from "@wyco/core/shell";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
    fetchAccess,
    fetchAppStatus,
    startApp,
    stopApp,
    type AccessOrigin,
    type AppSummary,
    type GatedErrorEntry,
    type ViewBundle,
    type ViewJsonEntry,
} from "../api.js";
import { capabilitiesOf, reachSummary, reveal } from "../describe.js";
import { useViewUpdates } from "../useViewUpdates.js";
import { Access } from "./Disclosure.js";
import { Icon, Time } from "./Icon.js";
import { RequestCard } from "./Questions.js";
import { SandboxedViewHost } from "./SandboxedViewHost.js";
import { Value } from "./Value.js";

export interface TileLayout {
    /** Columns out of WORKSPACE_COLUMNS. */
    span: number;
    /** Fixed height in pixels, or null to follow the content. */
    height: number | null;
}

export const DEFAULT_LAYOUT: TileLayout = { span: DEFAULT_TILE_SPAN, height: null };
const SPANS = [4, 6, 8, WORKSPACE_COLUMNS];
/** Matches `grid-auto-rows` of `.canvas`. */
const ROW_HEIGHT = 4;
const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));

export interface TileFrameProps {
    id: string;
    order: number;
    layout: TileLayout;
    maximized: boolean;
    onLayout: (layout: TileLayout) => void;
    onMaximize: () => void;
    onClose: () => void;
    onMove: (delta: -1 | 1) => void;
    onDragStart: () => void;
    onDragOver: () => void;
    onDragEnd: () => void;
}

/**
 * A movable, resizable panel. Position uses CSS `order`, because moving an iframe in the DOM
 * would reload it.
 */
function TileFrame({
    frame,
    title,
    isPaused = false,
    aside,
    actions,
    above,
    children,
    contentHeight,
}: {
    frame: TileFrameProps;
    title: string;
    isPaused?: boolean;
    aside?: ReactNode;
    actions?: ReactNode;
    /** Trusted content between the title bar and the body, where a view cannot draw. */
    above?: ReactNode;
    children: ReactNode;
    /** Reported height of an iframe body, which cannot size itself. */
    contentHeight?: number;
}) {
    const tileRef = useRef<HTMLElement | null>(null);
    const bodyRef = useRef<HTMLDivElement | null>(null);
    const { layout, maximized } = frame;

    // Spanning many thin rows by measured height packs tiles without gaps below short ones
    useEffect(() => {
        const tile = tileRef.current;
        if (!tile) return;
        const observer = new ResizeObserver(() => {
            tile.style.gridRowEnd = `span ${Math.ceil((tile.offsetHeight + SHELL_FRAME.tileGap) / ROW_HEIGHT)}`;
        });
        observer.observe(tile);
        return () => observer.disconnect();
    }, []);

    const startResize = (ev: React.PointerEvent<HTMLButtonElement>) => {
        const tile = tileRef.current;
        const canvas = tile?.parentElement;
        const body = bodyRef.current;
        if (!tile || !canvas || !body) return;
        ev.preventDefault();
        const handle = ev.currentTarget;
        handle.setPointerCapture(ev.pointerId);
        canvas.dataset.busy = "true"; // lets the pointer pass over iframes
        const from = { x: ev.clientX, y: ev.clientY, w: tile.offsetWidth, h: body.offsetHeight };
        const column = canvas.clientWidth / WORKSPACE_COLUMNS;

        const move = (e: PointerEvent) =>
            frame.onLayout({
                span: clamp(
                    Math.round((from.w + e.clientX - from.x) / column),
                    MIN_TILE_SPAN,
                    WORKSPACE_COLUMNS,
                ),
                height: clamp(Math.round(from.h + e.clientY - from.y), MIN_TILE_HEIGHT, MAX_TILE_HEIGHT),
            });
        const stop = () => {
            delete canvas.dataset.busy;
            handle.removeEventListener("pointermove", move);
            handle.removeEventListener("pointerup", stop);
            handle.removeEventListener("pointercancel", stop);
        };
        handle.addEventListener("pointermove", move);
        handle.addEventListener("pointerup", stop);
        handle.addEventListener("pointercancel", stop);
    };

    const auto = contentHeight ? clamp(contentHeight, MIN_TILE_HEIGHT, MAX_AUTO_TILE_HEIGHT) : undefined;
    const nextSpan = SPANS.find((s) => s > layout.span) ?? SPANS[0]!;

    return (
        <article
            ref={tileRef}
            className="tile"
            id={`tile-${frame.id}`}
            data-max={maximized || undefined}
            data-paused={isPaused || undefined}
            style={{ order: frame.order, gridColumn: `span ${layout.span}` }}
            aria-label={title}
            onDragOver={(e) => {
                e.preventDefault();
                frame.onDragOver();
            }}
            onDrop={(e) => e.preventDefault()}
        >
            <header
                className="tile-bar"
                draggable={!maximized}
                onDragStart={(e) => {
                    e.dataTransfer.effectAllowed = "move";
                    e.dataTransfer.setData("text/plain", title);
                    // Changing the page inside dragstart cancels the drag in Chrome
                    setTimeout(frame.onDragStart);
                }}
                onDragEnd={frame.onDragEnd}
            >
                <h2>{title}</h2>
                {aside}
                <div className="tile-tools">
                    {actions}
                    <button type="button" className="icon-button only-focus" aria-label="Move earlier" onClick={() => frame.onMove(-1)}>
                        <Icon name="left" />
                    </button>
                    <button type="button" className="icon-button only-focus" aria-label="Move later" onClick={() => frame.onMove(1)}>
                        <Icon name="right" />
                    </button>
                    <button
                        type="button"
                        className="icon-button wide-only"
                        title="Change width"
                        aria-label={`Change width, now ${layout.span} of ${WORKSPACE_COLUMNS} columns`}
                        onClick={() => frame.onLayout({ ...layout, span: nextSpan })}
                    >
                        <Icon name="wide" />
                    </button>
                    <button
                        type="button"
                        className="icon-button"
                        title={maximized ? "Back to workspace" : "Fill the workspace"}
                        aria-label={maximized ? "Back to workspace" : "Fill the workspace"}
                        onClick={frame.onMaximize}
                    >
                        <Icon name={maximized ? "shrink" : "grow"} />
                    </button>
                    <button type="button" className="icon-button" title="Close" aria-label={`Close ${title}`} onClick={frame.onClose}>
                        <Icon name="close" />
                    </button>
                </div>
            </header>
            {above}
            <div
                ref={bodyRef}
                className="tile-body"
                style={maximized ? undefined : { height: layout.height ?? auto }}
            >
                {children}
            </div>
            {!maximized && (
                <button
                    type="button"
                    className="resize"
                    tabIndex={-1}
                    aria-hidden="true"
                    title="Drag to resize. Double-click to fit the content."
                    onPointerDown={startResize}
                    onDoubleClick={() => frame.onLayout({ ...layout, height: null })}
                />
            )}
        </article>
    );
}

/** In place of the view: why wyco stopped the app, and how it can go on. */
function Paused({ app, onReview }: { app: AppSummary; onReview: () => void }) {
    let next = "It can't go on as it is. Ask your agent to update it.";
    if (app.requires_reapproval) {
        next = "It can go on if you allow this.";
    } else if (app.last_update_declined) {
        next = "You didn't allow this. Your agent can send you a version that does without it.";
    }

    return (
        <div className="pad paused">
            <p>Something it uses is no longer what you allowed, so wyco has stopped it:</p>
            <ul className="reasons">
                {app.paused_by.map((change) => (
                    <li key={change}>{change}</li>
                ))}
            </ul>
            <p>{next}</p>
            {app.requires_reapproval && (
                <button type="button" className="ask-button" onClick={onReview}>
                    Review
                </button>
            )}
            <p className="faint">
                If the source goes back to how it was, the app goes on by itself once wyco is restarted.
            </p>
        </div>
    );
}

export function AppTile({
    app,
    bundle,
    props,
    catalogue,
    frame,
    asks,
    onDecided,
    onRequestConfirmation,
    onNotify,
    onChanged,
    onReload,
    onReview,
}: {
    app: AppSummary;
    bundle: ViewBundle | null;
    props: Record<string, unknown>;
    catalogue: ReadonlyMap<string, CapabilityDescriptor>;
    frame: TileFrameProps;
    asks: ApprovalRequest[];
    onDecided: (requestId: string, approved: boolean) => void;
    onRequestConfirmation: (
        appId: string,
        capabilityId: string,
        input: unknown,
        required: ConfirmationMode,
        requestId: string,
    ) => Promise<boolean>;
    onNotify: (appId: string, level: string, message: string) => void;
    onChanged: () => Promise<void>;
    /** Replaces the view with the one now in use. */
    onReload: () => Promise<void>;
    onReview: () => void;
}) {
    const [panel, setPanel] = useState<"access" | "problems" | null>(null);
    const [contentHeight, setContentHeight] = useState<number>();
    const [problems, setProblems] = useState<GatedErrorEntry[]>([]);
    const [error, setError] = useState<string | null>(null);
    const [origins, setOrigins] = useState<AccessOrigin[]>([]);
    // What is approved is in force, and not what waits for a decision
    const manifest = app.approved_manifest ?? app.manifest;
    const access = app.approved_access ?? app.access;
    const caps = useMemo(() => capabilitiesOf(access, catalogue), [access, catalogue]);
    const isPaused = app.paused_by.length > 0;

    useEffect(() => {
        if (!app.has_watcher_bundle) return;
        const load = () =>
            fetchAppStatus(app.id).then((s) => setProblems(s.gated_errors), () => {});
        void load();
        const timer = setInterval(load, 5000);
        return () => clearInterval(timer);
    }, [app.id, app.has_watcher_bundle]);

    // Extra detail, so the panel shows without it if it cannot be loaded
    useEffect(() => {
        if (panel !== "access") {
            return;
        }

        let isCurrent = true;
        fetchAccess(app.id).then(
            (latest) => {
                if (isCurrent) {
                    setOrigins(latest);
                }
            },
            () => {},
        );
        return () => {
            isCurrent = false;
        };
    }, [app.id, app.updated_at, panel]);

    const updates = useViewUpdates({
        appId: app.id,
        open: bundle,
        currentKey: app.view_key,
        isPaused,
        onReload,
        onRemoved: frame.onClose,
    });

    const toggleBackground = async () => {
        setError(null);
        try {
            await (app.watcher_running ? stopApp(app.id) : startApp(app.id));
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
        await onChanged();
    };
    const toggle = (name: "access" | "problems") => setPanel(panel === name ? null : name);

    return (
        <TileFrame
            frame={frame}
            title={manifest.name}
            isPaused={isPaused}
            contentHeight={isPaused ? undefined : contentHeight}
            aside={
                <button
                    type="button"
                    className="link reach"
                    aria-expanded={panel === "access"}
                    onClick={() => toggle("access")}
                >
                    {isPaused ? "Paused" : reachSummary(manifest, caps)}
                </button>
            }
            actions={
                <>
                    {problems.length > 0 && (
                        <button type="button" className="link bad" aria-expanded={panel === "problems"} onClick={() => toggle("problems")}>
                            {problems.length} {problems.length === 1 ? "problem" : "problems"}
                        </button>
                    )}
                    {app.has_watcher_bundle && !isPaused && (
                        <label className="switch" title="Keeps running when this view is closed">
                            <input
                                type="checkbox"
                                role="switch"
                                checked={app.watcher_running}
                                onChange={() => void toggleBackground()}
                            />
                            Background
                        </label>
                    )}
                </>
            }
            above={
                <>
                    {asks.map((r) => (
                        <RequestCard
                            key={r.id}
                            req={r}
                            caps={caps}
                            appName={manifest.name}
                            onDecided={(ok) => onDecided(r.id, ok)}
                        />
                    ))}
                    {updates.isWaitingForUser && (
                        <p className="tile-panel" role="status">
                            {updates.failed
                                ? "Couldn't load the updated view, so you still see the previous one. "
                                : "This app was updated, and this older copy has stopped working. Reloading clears anything you entered here. "}
                            <button type="button" className="link" onClick={() => void updates.reload()}>
                                Reload
                            </button>
                        </p>
                    )}
                    {error && <p className="tile-panel bad" role="alert">{error}</p>}
                    {panel === "access" && (
                        <div className="tile-panel">
                            <Access
                                manifest={manifest}
                                approved={null}
                                access={access}
                                catalogue={catalogue}
                                origins={origins}
                            />
                        </div>
                    )}
                    {panel === "problems" && (
                        <ul className="tile-panel problems">
                            {problems.slice(-10).reverse().map((p, i) => (
                                <li key={`${p.at}-${i}`}>
                                    <Time at={p.at} /> {reveal(p.message)}
                                </li>
                            ))}
                        </ul>
                    )}
                </>
            }
        >
            {isPaused && <Paused app={app} onReview={onReview} />}
            {!isPaused && bundle === null && <p className="faint pad">Opening…</p>}
            {!isPaused && bundle && (
                <SandboxedViewHost
                    appId={app.id}
                    title={manifest.name}
                    bundleCode={bundle.code}
                    bundleKey={bundle.key}
                    viewProps={props}
                    capabilities={caps}
                    onRequestConfirmation={onRequestConfirmation}
                    onIframeNotify={(level, message) => onNotify(app.id, level, message)}
                    onContentHeight={setContentHeight}
                    onInput={updates.noteInput}
                />
            )}
        </TileFrame>
    );
}

/** A result the agent asked wyco to show the user without receiving it. */
export function ResultTile({
    entry,
    cap,
    frame,
}: {
    entry: ViewJsonEntry;
    cap: CapabilityDescriptor | undefined;
    frame: TileFrameProps;
}) {
    return (
        <TileFrame
            frame={frame}
            title={cap?.description || entry.capability_id}
            aside={<span className="faint">Shown only to you</span>}
        >
            <div className="pad">
                {entry.purpose && <p className="quote">The agent says: “{reveal(entry.purpose)}”</p>}
                <Value value={entry.signal.value} />
                <p className="faint">
                    <code>{entry.capability_id}</code> <Time at={entry.at} />
                </p>
            </div>
        </TileFrame>
    );
}
