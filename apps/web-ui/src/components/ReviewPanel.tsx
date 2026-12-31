import type { AskReason, CapabilityDescriptor } from "@wyco/core";
import { runsPerCall, unitTitle } from "@wyco/core/shell";
import { useEffect, useState } from "react";
import {
    approveUnits,
    declineUpdates,
    fetchWaitingCode,
    startUnit,
    type DeviceStatus,
    type UnitSummary,
} from "../api.js";
import {
    asksOnlyAboutCode,
    isNewCode,
    mainOf,
    makesCodeWait,
    namesOf,
    quoted,
    reveal,
    sinceRead,
    startsOnceAllowed,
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
    catalogue,
    keepsRunning,
    onKeepRunning,
}: {
    unit: UnitSummary;
    unasked: AskReason[];
    onUnasked: (unasked: AskReason[]) => void;
    catalogue: ReadonlyMap<string, CapabilityDescriptor>;
    keepsRunning: boolean;
    onKeepRunning: (isOn: boolean) => void;
}) {
    const { manifest, approved_manifest: approved } = unit;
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
                access={withUnasked(unit.access, manifest, unasked)}
                approvedAccess={unit.approved_access}
                catalogue={catalogue}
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
                <pre>{reveal(JSON.stringify(manifest, null, 2))}</pre>
            </details>
        </>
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

    const since = sinceRead(read, latest);
    const review = since === "same" && latest ? latest : read;
    const main = mainOf(review);
    const keepsRunning = (unit: UnitSummary) => keep[unit.id] ?? startsOnceAllowed(unit, review, devices);
    const unaskedIn = ({ id, unasked }: UnitSummary) => chosen[id] ?? unasked;
    const view = main.manifest.runs === "screen" ? main : null;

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
    const approve = () =>
        decide(async () => {
            const unasked = Object.fromEntries(review.map((unit) => [unit.id, unaskedIn(unit)]));
            await approveUnits(main.id, main.approval_digest, unasked);
            for (const unit of review) {
                if (canBeSwitchedOn(unit) && keepsRunning(unit)) {
                    await startUnit(unit.id);
                }
            }
            return view;
        });
    const decline = () =>
        decide(async () => {
            await declineUpdates(main.id, main.approval_digest);
            return null;
        });

    const answers = (
        <>
            <button type="button" className="secondary" onClick={onClose}>
                Not now
            </button>
            <button type="button" className="secondary" disabled={busy} onClick={() => void decline()}>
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
            title={titleOf(review)}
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
            <div className="review" key={main.approval_digest}>
                {review.length > 1 && <p>These use each other, so you decide on them together.</p>}
                {[...review].reverse().map((unit) => (
                    <section key={unit.id} className="review">
                        {review.length > 1 && <h3>{unitTitle(unit.id)}</h3>}
                        <ReviewedUnit
                            unit={unit}
                            unasked={unaskedIn(unit)}
                            onUnasked={(unasked) => setChosen((all) => ({ ...all, [unit.id]: unasked }))}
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
        </Panel>
    );
}
