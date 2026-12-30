import type { CapabilityDescriptor } from "@wyco/core";
import { unitTitle } from "@wyco/core/shell";
import { useEffect, useState } from "react";
import { fetchUnitStatus, type GatedErrorEntry, type UnitSummary } from "../api.js";
import { quoted, reveal, whyClosed } from "../describe.js";
import { Access, useOrigins } from "./Disclosure.js";
import { Time } from "./Icon.js";
import { Panel } from "./Panel.js";

/** In place of a unit that wyco stopped: why it did, and how the unit can go on. */
export function Paused({ unit, onReview }: { unit: UnitSummary; onReview: () => void }) {
    const canDecide = unit.decided_with.length > 0;
    let next = "It can't go on as it is. Ask your agent to update it.";
    if (canDecide) {
        next = "It can go on if you allow this.";
    } else if (unit.last_update_declined) {
        next = "You didn't allow this. Your agent can send you a version that does without it.";
    }

    return (
        <div className="paused">
            <p>Something it uses is no longer what you allowed, so wyco has stopped it:</p>
            <ul className="reasons">
                {unit.paused_by.map((change) => (
                    <li key={change}>{change}</li>
                ))}
            </ul>
            <p>{next}</p>
            {canDecide && (
                <button type="button" className="ask-button" onClick={onReview}>
                    Review
                </button>
            )}
            <p className="faint">
                If a source goes back to how it was, the app goes on by itself once wyco is restarted.
            </p>
        </div>
    );
}

function runState(unit: UnitSummary, users: UnitSummary[]): string {
    if (unit.switched_on) {
        return "It is running, and goes on until you switch it off or wyco stops.";
    }
    if (unit.running) {
        return "It is running because something uses it, and stops after that. Switch it on to keep it running.";
    }
    const names = users.map(({ id }) => unitTitle(id)).join(", ");
    return names
        ? `It isn't running. It starts when you open what uses it: ${names}.`
        : "It isn't running. Nothing else uses it, so it only runs when you switch it on.";
}

/** Tells the user about something in the list that they can't look at, such as a program. */
export function UnitPanel({
    unit,
    users,
    catalogue,
    onSwitch,
    onReview,
    onClose,
}: {
    unit: UnitSummary;
    /** The other units that use it. */
    users: UnitSummary[];
    catalogue: ReadonlyMap<string, CapabilityDescriptor>;
    onSwitch: () => void;
    onReview: () => void;
    onClose: () => void;
}) {
    const [problems, setProblems] = useState<GatedErrorEntry[]>([]);
    const origins = useOrigins(unit, true);
    const manifest = unit.approved_manifest ?? unit.manifest;
    const isPaused = unit.paused_by.length > 0;
    const closed = whyClosed(unit);

    useEffect(() => {
        if (unit.problems > 0) {
            fetchUnitStatus(unit.id).then((status) => setProblems(status.gated_errors), () => {});
        }
    }, [unit.id, unit.problems]);

    return (
        <Panel
            title={unitTitle(unit.id)}
            onClose={onClose}
            actions={
                <div className="ask-actions">
                    <button type="button" className="secondary" onClick={onClose}>
                        Close
                    </button>
                </div>
            }
        >
            <div className="review">
                <p className="quote">The agent says: {quoted(manifest.purpose)}</p>
                {isPaused && <Paused unit={unit} onReview={onReview} />}
                {!isPaused && closed && <p>{closed}</p>}
                {!isPaused && !closed && manifest.runs === "background" && (
                    <>
                        <p>{runState(unit, users)}</p>
                        <label className="switch">
                            <input type="checkbox" role="switch" checked={unit.switched_on} onChange={onSwitch} />
                            Keep it running in the background
                        </label>
                    </>
                )}
                {problems.length > 0 && (
                    <section>
                        <h4>What went wrong lately</h4>
                        <ul className="problems">
                            {problems.slice(-10).reverse().map((problem, i) => (
                                <li key={`${problem.at}-${i}`}>
                                    <Time at={problem.at} /> {reveal(problem.message)}
                                </li>
                            ))}
                        </ul>
                    </section>
                )}
                <Access
                    manifest={manifest}
                    approved={null}
                    access={unit.approved_access ?? unit.access}
                    catalogue={catalogue}
                    origins={origins}
                />
            </div>
        </Panel>
    );
}
