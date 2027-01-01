import type { ApprovalRequest, CapabilityDescriptor } from "@wyco/core";
import { unitTitle } from "@wyco/core/shell";
import { useState } from "react";
import type { AgentAction, DeviceStatus, PendingRequests, UnitNotification, UnitSummary } from "../api.js";
import { blockedLine, deviceQuestions, mainOf, namesOf, reveal, reviewLine } from "../describe.js";
import { AgentWarning } from "./AgentWarning.js";
import { DeviceQuestionCard, DeviceRow } from "./DeviceRow.js";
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
    notes: UnitNotification[];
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
                    <button type="button" className="note-unit" onClick={onOpen}>
                        {name}
                    </button>
                ) : (
                    <span className="note-unit">{name}</span>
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

export function Inbox({
    risky,
    devices,
    openDevice,
    onToggleDevice,
    requests,
    reviews,
    errors,
    notifications,
    units,
    caps,
    readAt,
    muted,
    onReview,
    onShowUnit,
    onDecided,
    onClear,
    onMute,
    onClose,
    desktopAlerts,
}: {
    /** What agents may do for now that can do harm. */
    risky: readonly AgentAction[];
    devices: DeviceStatus[];
    /** The source of the one whose list is open. */
    openDevice: string | null;
    onToggleDevice: (source: string) => void;
    requests: ApprovalRequest[];
    /** One entry for each decision, with the units that it covers. */
    reviews: UnitSummary[][];
    errors: PendingRequests["errors"];
    notifications: UnitNotification[];
    units: ReadonlyMap<string, UnitSummary>;
    caps: ReadonlyMap<string, CapabilityDescriptor>;
    readAt: number;
    muted: string[];
    onReview: (unitId: string) => void;
    onShowUnit: (unitId: string) => void;
    onDecided: () => void;
    onClear: (unitIds: string[]) => void;
    onMute: (unitId: string) => void;
    onClose: () => void;
    desktopAlerts: { on: boolean; toggle: () => void } | null;
}) {
    const groups = new Map<string, UnitNotification[]>();
    for (const n of notifications) {
        const group = groups.get(n.unit_id);
        if (group) {
            group.push(n);
        } else {
            groups.set(n.unit_id, [n]);
        }
    }
    const questions = deviceQuestions(devices);
    const waiting = requests.length + reviews.length + questions.length;
    // The others that are paused can be reviewed
    const stuck = [...units.values()].filter((u) => u.paused_by.length > 0 && u.decided_with.length === 0);
    const blocked = [...units.values()].filter((u) => u.blocked.length > 0);

    return (
        <aside className="inbox" aria-label="Inbox">
            <div className="inbox-head">
                <h2>Inbox</h2>
                <button type="button" className="icon-button" aria-label="Hide inbox" onClick={onClose}>
                    <Icon name="close" />
                </button>
            </div>

            {risky.length > 0 && <AgentWarning risky={risky} catalogue={caps} onChanged={onDecided} />}

            {devices.map((device) => (
                <DeviceRow
                    key={device.source}
                    device={device}
                    isOpen={device.source === openDevice}
                    onToggle={() => onToggleDevice(device.source)}
                    onChanged={onDecided}
                />
            ))}

            <div aria-live="polite">
                {questions.map((question) => (
                    <DeviceQuestionCard key={question.id} question={question} onDecided={onDecided} />
                ))}
                {reviews.map((review) => (
                    <button
                        type="button"
                        key={mainOf(review).id}
                        className="ask ask-row"
                        onClick={() => onReview(mainOf(review).id)}
                    >
                        <strong>{namesOf(review)}</strong>
                        {reviewLine(review)}
                    </button>
                ))}
                {stuck.map((unit) => (
                    <button type="button" key={unit.id} className="stopped-row" onClick={() => onShowUnit(unit.id)}>
                        <strong>{unitTitle(unit.id)}</strong>
                        is paused, because something it uses changed
                    </button>
                ))}
                {blocked.map((unit) => (
                    <button type="button" key={unit.id} className="stopped-row" onClick={() => onShowUnit(unit.id)}>
                        <strong>{unitTitle(unit.id)}</strong>
                        {blockedLine(unit, caps)}
                    </button>
                ))}
                {requests.map((r) =>
                    r.kind === "unit_call" ? (
                        <button type="button" key={r.id} className="ask ask-row" onClick={() => onShowUnit(r.view_id!)}>
                            <strong>{unitTitle(r.view_id!)}</strong> is waiting for your answer
                        </button>
                    ) : (
                        // The stage is in the key, so typed text never carries over to the next decision
                        <RequestCard
                            key={`${r.id}:${r.status}`}
                            req={r}
                            caps={caps}
                            unitName={r.kind === "input" || r.kind === "switch" ? unitTitle(r.target) : undefined}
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
                    {[...groups].map(([unitId, notes]) => (
                        <NoteGroup
                            key={unitId}
                            name={unitTitle(unitId)}
                            notes={notes}
                            readAt={readAt}
                            muted={muted.includes(unitId)}
                            onOpen={units.has(unitId) ? () => onShowUnit(unitId) : undefined}
                            onClear={() => onClear([unitId])}
                            onMute={() => onMute(unitId)}
                        />
                    ))}
                </section>
            )}

            {waiting === 0 && stuck.length === 0 && blocked.length === 0 && groups.size === 0 && (
                <p className="faint">Nothing needs you. Questions from wyco and messages from your apps arrive here.</p>
            )}

            {errors.length > 0 && (
                <details className="problems">
                    <summary>Calls that went wrong ({errors.length})</summary>
                    <p className="faint">Whoever made the call isn't told why.</p>
                    <ul>
                        {errors.slice(-10).reverse().map((e, i) => (
                            <li key={`${e.at}-${i}`}>
                                {e.unit_id ? unitTitle(e.unit_id) : "An agent"}: <code>{e.capability_id}</code>{" "}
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
