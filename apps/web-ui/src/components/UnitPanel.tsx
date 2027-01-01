import type { AskReason, CapabilityDescriptor } from "@wyco/core";
import { runsPerCall, unitTitle } from "@wyco/core/shell";
import { useEffect, useState } from "react";
import { fetchUnitStatus, type DeviceStatus, type GatedErrorEntry, type UnitSummary } from "../api.js";
import { quoted, reveal, startersOf, turnedOffWith, whyClosed } from "../describe.js";
import { AskTable } from "./AskTable.js";
import { DeviceLabels } from "./DeviceLabels.js";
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

function runState(unit: UnitSummary, users: UnitSummary[], isPerCall: boolean): string {
    const names = startersOf(unit.id, users).map(({ id }) => unitTitle(id)).join(", ");
    if (isPerCall) {
        const now = unit.running ? "It is running for something that uses it." : "It isn't running.";
        return names
            ? `${now} It starts each time one of these needs it, and stops after that: ${names}.`
            : `${now} It only runs when something uses it, and nothing does.`;
    }
    if (unit.switched_on) {
        return "It is running, and goes on until you switch it off or wyco stops.";
    }
    if (unit.running) {
        return "It is running because something uses it, and stops after that. Switch it on to keep it running.";
    }
    return names
        ? `It isn't running. It starts when one of these needs it: ${names}.`
        : "It isn't running. Nothing else starts it, so it only runs when you switch it on.";
}

/** Tells the user about something in the list that they can't look at, such as a program. */
export function UnitPanel({
    unit,
    users,
    catalogue,
    devices,
    onSwitch,
    onUnasked,
    onTurnedOff,
    onReview,
    onShowDevice,
    onClose,
}: {
    unit: UnitSummary;
    /** The other units that use it. */
    users: UnitSummary[];
    catalogue: ReadonlyMap<string, CapabilityDescriptor>;
    devices: DeviceStatus[];
    onSwitch: () => void;
    onUnasked: (unasked: AskReason[]) => Promise<void>;
    onTurnedOff: (ids: string[]) => Promise<void>;
    onReview: () => void;
    onShowDevice: (source: string) => void;
    onClose: () => void;
}) {
    const [problems, setProblems] = useState<GatedErrorEntry[]>([]);
    const origins = useOrigins(unit, true);
    const manifest = unit.approved_manifest ?? unit.manifest;
    const isPaused = unit.paused_by.length > 0;
    const closed = whyClosed(unit);
    const isPerCall = runsPerCall(manifest);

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
                        <p>
                            {runState(unit, users, isPerCall)}{" "}
                            <DeviceLabels devices={devices} unitId={unit.id} onShowDevice={onShowDevice} />
                        </p>
                        {!isPerCall && (
                            <label className="switch">
                                <input type="checkbox" role="switch" checked={unit.switched_on} onChange={onSwitch} />
                                Keep it running in the background
                            </label>
                        )}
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
                    access={unit.approved_access ?? unit.access}
                    turnedOff={unit.approved_turned_off}
                    catalogue={catalogue}
                    origins={origins}
                    onTurn={(id, isOn) => onTurnedOff(turnedOffWith(unit.approved_turned_off, id, isOn))}
                />
            </div>
        </Panel>
    );
}
