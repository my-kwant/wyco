import type { CapabilityDescriptor } from "@wyco/core";
import { unitTitle } from "@wyco/core/shell";
import { useState } from "react";
import { approveUnits, declineUpdates, startUnit, type UnitSummary } from "../api.js";
import { mainOf, namesOf, quoted, reveal, sinceRead } from "../describe.js";
import { Access } from "./Disclosure.js";
import { Panel } from "./Panel.js";
import { Value } from "./Value.js";

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

function titleOf(review: UnitSummary[]): string {
    const names = namesOf(review, quoted);
    if (review.some((unit) => unit.paused_by.length > 0)) {
        return `Let ${names} go on?`;
    }
    if (review.some((unit) => unit.approved_manifest)) {
        return `${names} ${review.length > 1 ? "want" : "wants"} different access`;
    }
    return `Allow ${names}?`;
}

/** What one of the units would be able to do. */
function ReviewedUnit({
    unit,
    catalogue,
    keepsRunning,
    onKeepRunning,
}: {
    unit: UnitSummary;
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
            {unit.approval_lost && (
                <p>
                    You allowed this before, but wyco no longer has a record of what that covered. It has
                    stopped until you allow it again.
                </p>
            )}
            {!approved && <p>If you allow it, it can:</p>}
            {approved && unit.paused_by.length > 0 && (
                <p>
                    Something it uses has changed, so it has stopped until you decide. What is different from
                    what you allowed is marked.
                </p>
            )}
            {approved && unit.paused_by.length === 0 && (
                <p>Changes are marked. It keeps its current access until you decide.</p>
            )}
            {otherReasons.length > 0 && (
                <ul className="reasons">
                    {otherReasons.map((reason) => (
                        <li key={reason}>{reason}</li>
                    ))}
                </ul>
            )}
            <Access
                manifest={manifest}
                approved={approved}
                access={unit.access}
                approvedAccess={unit.approved_access}
                catalogue={catalogue}
            />
            {manifest.runs === "background" && !unit.switched_on && (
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
    onDone,
    onClose,
}: {
    /** The units as they were when the user opened this. */
    opened: UnitSummary[];
    /** The units as they are now, or undefined if nothing about them waits any more. */
    latest: UnitSummary[] | undefined;
    catalogue: ReadonlyMap<string, CapabilityDescriptor>;
    /** Called after the daemon accepted the decision, with the view to open, if there is one. */
    onDone: (view: UnitSummary | null) => Promise<void>;
    onClose: () => void;
}) {
    // What the user is reading stays as it is until they ask for the new version
    const [read, setRead] = useState(opened);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    /** What the user said about each program. Nothing runs one that no other unit uses, so it starts on. */
    const [keep, setKeep] = useState<Record<string, boolean>>({});

    const since = sinceRead(read, latest);
    const review = since === "same" && latest ? latest : read;
    const main = mainOf(review);
    const keepsRunning = ({ id }: UnitSummary) =>
        keep[id] ?? !review.some(({ manifest }) => id in manifest.uses);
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
            await approveUnits(main.id, main.approval_digest);
            for (const unit of review) {
                if (unit.manifest.runs === "background" && !unit.switched_on && keepsRunning(unit)) {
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
                            catalogue={catalogue}
                            keepsRunning={keepsRunning(unit)}
                            onKeepRunning={(isOn) => setKeep((all) => ({ ...all, [unit.id]: isOn }))}
                        />
                    </section>
                ))}
                <p className="faint">
                    What stands in “quotation marks” was written by the agent or a source, and wyco hasn't
                    checked it. You are allowing this access, not one version of the code. An agent can change
                    the code later without asking, as long as it stays within this access.
                </p>
            </div>
        </Panel>
    );
}
