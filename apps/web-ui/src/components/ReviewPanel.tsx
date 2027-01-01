import type { AskReason, CapabilityDescriptor } from "@wyco/core";
import { runsPerCall, unitTitle } from "@wyco/core/shell";
import { useEffect, useState } from "react";
import {
    approveUnits,
    declineUpdates,
    fetchWaitingCode,
    reviewWith,
    startUnit,
    type DeviceStatus,
    type PartsByUnit,
    type Reviewed,
    type UnitSummary,
} from "../api.js";
import {
    asksOnlyAboutCode,
    coveredAbove,
    isNewCode,
    linesOf,
    mainOf,
    makesCodeWait,
    nameOfCall,
    namesOf,
    quoted,
    reveal,
    sinceRead,
    startsOnceAllowed,
    turnedOffWith,
    withUnasked,
} from "../describe.js";
import { AskTable } from "./AskTable.js";
import { Access } from "./Disclosure.js";
import { Panel } from "./Panel.js";
import { Value } from "./Value.js";

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

function titleOf(review: UnitSummary[]): string {
    const names = namesOf(review, quoted);
    if (review.some((unit) => unit.paused_by.length > 0)) {
        return `Let ${names} go on?`;
    }
    if (asksOnlyAboutCode(review)) {
        return `Let ${names} run new code?`;
    }
    if (review.some((unit) => unit.approved_manifest)) {
        return `${names} ${review.length > 1 ? "want" : "wants"} different access`;
    }
    return `Allow ${names}?`;
}

/** Whether the user can choose to keep a unit running that doesn't yet. */
function canBeSwitchedOn({ manifest, switched_on: isOn }: UnitSummary): boolean {
    return manifest.runs === "background" && !runsPerCall(manifest) && !isOn;
}

/** What an agent wrote, for the user to read before it runs. */
function NewCode({ unitId }: { unitId: string }) {
    const [source, setSource] = useState<string | null>(null);
    useEffect(() => {
        fetchWaitingCode(unitId).then(setSource, () => {});
    }, [unitId]);
    return (
        <details>
            <summary>The new code</summary>
            <pre>{source === null ? "Loading…" : reveal(source)}</pre>
        </details>
    );
}

/** What one of the units would be able to do. */
function ReviewedUnit({
    unit,
    unasked,
    onUnasked,
    onTurn,
    covered,
    catalogue,
    keepsRunning,
    onKeepRunning,
}: {
    unit: UnitSummary;
    unasked: AskReason[];
    onUnasked: (unasked: AskReason[]) => void;
    onTurn: (id: string, isOn: boolean) => Promise<void>;
    /** What says the same as a line further up, by ID. */
    covered: ReadonlySet<string> | undefined;
    catalogue: ReadonlyMap<string, CapabilityDescriptor>;
    keepsRunning: boolean;
    onKeepRunning: (isOn: boolean) => void;
}) {
    const { manifest, approved_manifest: approved, turned_off: turnedOff } = unit;
    const allUses = { ...manifest.uses, ...Object.fromEntries(turnedOff.map(({ grant, access }) => [access.id, grant])) };
    // The access list below already shows these two
    const otherReasons = unit.escalation_reasons.filter(
        (reason) => !/^(Added new capability|Widened disclosure tier)/.test(reason),
    );

    return (
        <>
            <p className="quote">The agent says: {quoted(manifest.purpose)}</p>
            {!approved && <p>If you allow it, it can:</p>}
            {approved && unit.paused_by.length > 0 && (
                <p>
                    Something it uses has changed, so it has stopped until you decide. What is different from
                    what you allowed is marked.
                </p>
            )}
            {approved && unit.paused_by.length === 0 && (
                <p>
                    {asksOnlyAboutCode([unit])
                        ? "Its access stays the same. The code in use goes on until you decide."
                        : "Changes are marked. It keeps its current access until you decide."}
                </p>
            )}
            {otherReasons.length > 0 && (
                <ul className="reasons">
                    {otherReasons.map((reason) => (
                        <li key={reason}>{reason}</li>
                    ))}
                </ul>
            )}
            {unit.escalation_reasons.some(isNewCode) && <NewCode unitId={unit.id} />}
            <Access
                manifest={manifest}
                approved={approved}
                access={unit.access}
                approvedAccess={unit.approved_access}
                turnedOff={turnedOff}
                approvedTurnedOff={unit.approved_turned_off}
                covered={covered}
                catalogue={catalogue}
                onTurn={onTurn}
            />
            <AskTable
                manifest={manifest}
                access={unit.access}
                unasked={unasked}
                catalogue={catalogue}
                onChange={onUnasked}
            />
            {canBeSwitchedOn(unit) && (
                <label className="switch">
                    <input
                        type="checkbox"
                        role="switch"
                        checked={keepsRunning}
                        onChange={(event) => onKeepRunning(event.target.checked)}
                    />
                    Keep it running in the background, also when you don't look at it
                </label>
            )}
            {unit.view_check === "not_checked" && (
                <p>wyco couldn't test this view before showing it to you, so it may not work.</p>
            )}
            {Object.keys(unit.input).length > 0 && (
                <details>
                    <summary>Starting values the agent gave it</summary>
                    <Value value={unit.input} />
                </details>
            )}
            <details>
                <summary>Full manifest</summary>
                <pre>{reveal(JSON.stringify({ ...manifest, uses: allUses }, null, 2))}</pre>
            </details>
        </>
    );
}

/** Lets the user say what they don't want. They don't have to. */
function Unwanted({
    shown,
    unwanted,
    catalogue,
    onChange,
}: {
    shown: UnitSummary[];
    unwanted: PartsByUnit;
    catalogue: ReadonlyMap<string, CapabilityDescriptor>;
    onChange: (unwanted: PartsByUnit) => void;
}) {
    return (
        <div className="review">
            <p>
                What don't you want? The agent hears it, and can send you a version without it. You can also just
                decline.
            </p>
            <ul className="unwanted">
                {linesOf(shown).map(({ unitId, id }) => {
                    const ids = unwanted[unitId] ?? [];
                    const isUnwanted = ids.includes(id);
                    const others = ids.filter((other) => other !== id);
                    return (
                        <li key={`${unitId} ${id}`}>
                            <label>
                                <input
                                    type="checkbox"
                                    checked={isUnwanted}
                                    onChange={() => onChange({ ...unwanted, [unitId]: isUnwanted ? others : [...ids, id] })}
                                />
                                <span>
                                    {nameOfCall(id, catalogue)}
                                    {shown.length > 1 && `, used by ${unitTitle(unitId)}`}
                                </span>
                            </label>
                        </li>
                    );
                })}
            </ul>
        </div>
    );
}

/**
 * Approval of new units, or of updates that change what approved ones may reach. Those that use each
 * other are one question, because none of them would work without the others.
 */
export function ReviewPanel({
    opened,
    latest,
    catalogue,
    devices,
    onDone,
    onClose,
}: {
    /** The units as they were when the user opened this. */
    opened: UnitSummary[];
    /** The units as they are now, or undefined if nothing about them waits any more. */
    latest: UnitSummary[] | undefined;
    catalogue: ReadonlyMap<string, CapabilityDescriptor>;
    devices: DeviceStatus[];
    /** Called after the daemon accepted the decision, with the view to open, if there is one. */
    onDone: (view: UnitSummary | null) => Promise<void>;
    onClose: () => void;
}) {
    // What the user is reading stays as it is until they ask for the new version
    const [read, setRead] = useState(opened);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    /** Which programs the user wants to keep running, where they said so. */
    const [keep, setKeep] = useState<Record<string, boolean>>({});
    /** What they don't want to be asked about, where that isn't what they chose before. */
    const [chosen, setChosen] = useState<Record<string, AskReason[]>>({});
    /** What comes of the parts that they turned off or on here, and which version they did that in. */
    const [turned, setTurned] = useState<{ digest: string; units: Record<string, Reviewed> } | null>(null);
    /** Null until they decline, and then what they say they don't want. */
    const [unwanted, setUnwanted] = useState<PartsByUnit | null>(null);

    const since = sinceRead(read, latest);
    const waiting = since === "same" && latest ? latest : read;
    /** The version that waits, whatever they turn off. */
    const version = mainOf(waiting).approval_digest;
    const review = waiting.map((unit) => ({ ...unit, ...(turned?.digest === version ? turned.units[unit.id] : {}) }));
    const main = mainOf(review);
    const keepsRunning = (unit: UnitSummary) => keep[unit.id] ?? startsOnceAllowed(unit, review, devices);
    const unaskedIn = ({ id, unasked }: UnitSummary) => chosen[id] ?? unasked;
    const view = main.manifest.runs === "screen" ? main : null;
    const turnedOff = Object.fromEntries(
        review.map(({ id, turned_off: parts }) => [id, parts.map(({ access }) => access.id)]),
    );
    /** As the user reads it, from the top. */
    const shown = [...review]
        .reverse()
        .map((unit) => ({ ...unit, access: withUnasked(unit.access, unit.manifest, unaskedIn(unit)) }));
    const covered = coveredAbove(shown);

    const decide = async (work: () => Promise<UnitSummary | null>) => {
        setBusy(true);
        setError(null);
        try {
            await onDone(await work());
        } catch (err) {
            setError(message(err));
            setBusy(false);
        }
    };
    const turn = async (unit: UnitSummary, id: string, isOn: boolean) => {
        setBusy(true);
        setError(null);
        try {
            const next = { ...turnedOff, [unit.id]: turnedOffWith(unit.turned_off, id, isOn) };
            setTurned({ digest: version, units: await reviewWith(main.id, next) });
        } catch (err) {
            setError(message(err));
        }
        setBusy(false);
    };
    const approve = () =>
        decide(async () => {
            const unasked = Object.fromEntries(review.map((unit) => [unit.id, unaskedIn(unit)]));
            await approveUnits(main.id, main.approval_digest, { unasked, turnedOff });
            for (const unit of review) {
                if (canBeSwitchedOn(unit) && keepsRunning(unit)) {
                    await startUnit(unit.id);
                }
            }
            return view;
        });
    const decline = () =>
        decide(async () => {
            await declineUpdates(main.id, version, unwanted ?? {});
            return null;
        });
    // There is nothing to choose if it only has other code, or uses nothing
    const canSayWhy = !asksOnlyAboutCode(review) && linesOf(shown).length > 0;

    const answers = unwanted ? (
        <>
            <button type="button" className="secondary" disabled={busy} onClick={() => setUnwanted(null)}>
                Back
            </button>
            <button type="button" disabled={busy} onClick={() => void decline()}>
                Decline
            </button>
        </>
    ) : (
        <>
            <button type="button" className="secondary" onClick={onClose}>
                Not now
            </button>
            <button
                type="button"
                className="secondary"
                disabled={busy}
                onClick={() => (canSayWhy ? setUnwanted({}) : void decline())}
            >
                Decline
            </button>
            <button type="button" disabled={busy} onClick={() => void approve()}>
                {view ? "Allow and open" : "Allow"}
            </button>
        </>
    );
    // While an answer is on its way, a change is the answer itself
    const notice = busy || since === "same" ? null : since;

    return (
        <Panel
            title={unwanted ? `Decline ${namesOf(review, quoted)}?` : titleOf(review)}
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
                                    setChosen({});
                                    setTurned(null);
                                    setUnwanted(null);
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
            {unwanted ? (
                <Unwanted shown={shown} unwanted={unwanted} catalogue={catalogue} onChange={setUnwanted} />
            ) : (
                <div className="review" key={version}>
                    {review.length > 1 && <p>These use each other, so you decide on them together.</p>}
                    {shown.map((unit) => (
                        <section key={unit.id} className="review">
                            {review.length > 1 && <h3>{unitTitle(unit.id)}</h3>}
                            <ReviewedUnit
                                unit={unit}
                                unasked={unaskedIn(unit)}
                                onUnasked={(unasked) => setChosen((all) => ({ ...all, [unit.id]: unasked }))}
                                onTurn={(id, isOn) => turn(unit, id, isOn)}
                                covered={covered.get(unit.id)}
                                catalogue={catalogue}
                                keepsRunning={keepsRunning(unit)}
                                onKeepRunning={(isOn) => setKeep((all) => ({ ...all, [unit.id]: isOn }))}
                            />
                        </section>
                    ))}
                    <p className="faint">
                        What stands in “quotation marks” was written by the agent or a source, and wyco hasn't
                        checked it. You are allowing this access, not one version of the code.{" "}
                        {review.some((unit) => unaskedIn(unit).some(makesCodeWait))
                            ? "With what you switched off above, new code waits for you even if it stays within this access."
                            : "An agent can change the code later without asking, as long as it stays within this access."}
                    </p>
                </div>
            )}
        </Panel>
    );
}
