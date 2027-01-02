import type { ApprovalRequest, AskReason, CapabilityDescriptor, ConfirmationMode, Look } from "@wyco/core";
import { stylesOf } from "@wyco/core/look";
import {
    DEFAULT_TILE_SPAN,
    MAX_AUTO_TILE_HEIGHT,
    MAX_TILE_HEIGHT,
    MIN_TILE_HEIGHT,
    MIN_TILE_SPAN,
    SHELL_FRAME,
    WORKSPACE_COLUMNS,
    unitTitle,
} from "@wyco/core/shell";
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { DeviceStatus, UnitSummary, ViewBundle, ViewJsonEntry } from "../api.js";
import { capabilitiesOf, reachSummary, reveal, turnedOffWith } from "../describe.js";
import { useViewUpdates } from "../useViewUpdates.js";
import { AskTable } from "./AskTable.js";
import { DeviceLabels } from "./DeviceLabels.js";
import { Access, useOrigins } from "./Disclosure.js";
import { Icon, Time } from "./Icon.js";
import { RequestCard } from "./Questions.js";
import { SandboxedViewHost } from "./SandboxedViewHost.js";
import { Paused } from "./UnitPanel.js";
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

/** The title bar takes the colors of the view below it. Their names in the stylesheet of the shell differ. */
function barStyle(look: Look): CSSProperties | undefined {
    const styles = stylesOf(look);
    if (!styles) {
        return undefined;
    }
    const { bg, surface, ink, muted, line, accent } = styles.variables;
    return {
        colorScheme: styles.scheme,
        "--panel": bg,
        "--hover": surface,
        "--ink": ink,
        "--muted": muted,
        "--line": line,
        "--accent": accent,
    } as CSSProperties;
}

/**
 * A movable, resizable panel. Position uses CSS `order`, because moving an iframe in the DOM
 * would reload it.
 */
function TileFrame({
    frame,
    title,
    isPaused = false,
    look = {},
    aside,
    above,
    children,
    contentHeight,
}: {
    frame: TileFrameProps;
    title: string;
    isPaused?: boolean;
    look?: Look;
    aside?: ReactNode;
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
        if (!tile) {
            return;
        }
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
        if (!tile || !canvas || !body) {
            return;
        }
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
                style={isPaused ? undefined : barStyle(look)}
                draggable={!maximized}
                onDragStart={(e) => {
                    e.dataTransfer.effectAllowed = "move";
                    e.dataTransfer.setData("text/plain", title);
                    // Changing the page inside dragstart cancels the drag in Chrome
                    setTimeout(frame.onDragStart);
                }}
                onDragEnd={frame.onDragEnd}
            >
                <h2 title={title}>{title}</h2>
                {aside}
                <div className="tile-tools">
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

export function UnitTile({
    unit,
    bundle,
    input,
    catalogue,
    devices,
    frame,
    asks,
    onDecided,
    onRequestConfirmation,
    onReload,
    onUnasked,
    onTurnedOff,
    onReview,
    onShowDevice,
}: {
    unit: UnitSummary;
    bundle: ViewBundle | null;
    input: Record<string, unknown>;
    catalogue: ReadonlyMap<string, CapabilityDescriptor>;
    devices: DeviceStatus[];
    frame: TileFrameProps;
    asks: ApprovalRequest[];
    onDecided: (requestId: string, approved: boolean) => void;
    onRequestConfirmation: (
        unitId: string,
        capabilityId: string,
        input: unknown,
        required: ConfirmationMode,
        requestId: string,
    ) => Promise<boolean>;
    /** Replaces the view with the one now in use. */
    onReload: () => Promise<void>;
    onUnasked: (unasked: AskReason[]) => Promise<void>;
    onTurnedOff: (ids: string[]) => Promise<void>;
    onReview: () => void;
    onShowDevice: (source: string) => void;
}) {
    const [showsAccess, setShowsAccess] = useState(false);
    const [contentHeight, setContentHeight] = useState<number>();
    const origins = useOrigins(unit, showsAccess);
    const title = unitTitle(unit.id);
    // What is approved is in force, and not what waits for a decision
    const manifest = unit.approved_manifest ?? unit.manifest;
    const access = unit.approved_access ?? unit.access;
    const caps = useMemo(() => capabilitiesOf(access, catalogue), [access, catalogue]);
    const isPaused = unit.paused_by.length > 0;
    const reach = `${reachSummary(manifest, caps)}${unit.approved_unasked.length > 0 ? ", asks less" : ""}`;

    const updates = useViewUpdates({
        unitId: unit.id,
        open: bundle,
        currentKey: unit.view_key,
        isPaused,
        onReload,
        onRemoved: frame.onClose,
    });

    return (
        <TileFrame
            frame={frame}
            title={title}
            isPaused={isPaused}
            look={manifest.look}
            contentHeight={isPaused ? undefined : contentHeight}
            aside={
                <>
                    <button
                        type="button"
                        className="link reach"
                        title={isPaused ? undefined : reach}
                        aria-expanded={showsAccess}
                        onClick={() => setShowsAccess(!showsAccess)}
                    >
                        {isPaused ? "Paused" : reach}
                    </button>
                    <DeviceLabels devices={devices} unitId={unit.id} onShowDevice={onShowDevice} />
                </>
            }
            above={
                <>
                    {asks.map((r) => (
                        <RequestCard
                            key={r.id}
                            req={r}
                            // Another unit may use what this one can't
                            caps={r.actor_id === unit.id ? caps : catalogue}
                            unitName={unitTitle(r.actor_id)}
                            usedBy={r.actor_id === unit.id ? undefined : title}
                            onDecided={(ok) => onDecided(r.id, ok)}
                            onTune={() => setShowsAccess(true)}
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
                    {showsAccess && (
                        <div className="tile-panel review">
                            {unit.approved_access && (
                                <AskTable
                                    manifest={manifest}
                                    access={unit.approved_access}
                                    unasked={unit.approved_unasked}
                                    catalogue={catalogue}
                                    onChange={onUnasked}
                                />
                            )}
                            <Access
                                manifest={manifest}
                                approved={null}
                                access={access}
                                turnedOff={unit.approved_turned_off}
                                catalogue={catalogue}
                                origins={origins}
                                onTurn={(id, isOn) => onTurnedOff(turnedOffWith(unit.approved_turned_off, id, isOn))}
                            />
                        </div>
                    )}
                </>
            }
        >
            {isPaused && (
                <div className="pad">
                    <Paused unit={unit} onReview={onReview} />
                </div>
            )}
            {!isPaused && bundle === null && <p className="faint pad">Opening…</p>}
            {!isPaused && bundle && (
                <SandboxedViewHost
                    unitId={unit.id}
                    title={title}
                    bundleCode={bundle.code}
                    bundleKey={bundle.key}
                    look={manifest.look}
                    viewProps={input}
                    capabilities={caps}
                    onRequestConfirmation={onRequestConfirmation}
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
