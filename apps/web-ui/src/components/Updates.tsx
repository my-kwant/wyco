import type { CapabilityDescriptor } from "@wyco/core";
import { unitTitle } from "@wyco/core/shell";
import { useEffect, useState } from "react";
import { fetchRevisions, type RevisionSummary, type UnitSummary } from "../api.js";
import { changeLines, revisionOutcome } from "../describe.js";
import { Time } from "./Icon.js";

type Caps = ReadonlyMap<string, CapabilityDescriptor>;

function Update({ revision, caps }: { revision: RevisionSummary; caps: Caps }) {
    const lines = changeLines(revision, (id) => caps.get(id)?.description || id);

    return (
        <li className="update" data-status={revision.status}>
            <div>
                <strong>Update {revision.number}</strong>
                <Time at={revision.decision?.at ?? revision.created_at} />
            </div>
            <p>{revisionOutcome(revision)}</p>
            {lines.length > 0 && (
                <ul className="reasons">
                    {lines.map((line) => (
                        <li key={line}>{line}</li>
                    ))}
                </ul>
            )}
        </li>
    );
}

function UnitUpdates({ unit, caps }: { unit: UnitSummary; caps: Caps }) {
    const [isOpen, setIsOpen] = useState(false);
    const [revisions, setRevisions] = useState<RevisionSummary[] | null>(null);
    const [failed, setFailed] = useState(false);

    // Loaded when opened, and again when the unit changes
    useEffect(() => {
        if (!isOpen) {
            return;
        }

        let isCurrent = true;
        fetchRevisions(unit.id).then(
            (latest) => {
                if (isCurrent) {
                    setRevisions(latest);
                    setFailed(false);
                }
            },
            () => {
                if (isCurrent) {
                    setFailed(true);
                }
            },
        );
        return () => {
            isCurrent = false;
        };
    }, [unit.id, unit.updated_at, isOpen]);

    return (
        <details onToggle={(event) => setIsOpen(event.currentTarget.open)}>
            <summary>{unitTitle(unit.id)}</summary>
            {failed && <p className="bad">Couldn't load its updates. Close and open this to try again.</p>}
            {revisions?.length === 0 && <p className="faint">Nothing finished yet.</p>}
            {revisions && revisions.length > 0 && (
                <ol className="updates">
                    {revisions.map((revision) => (
                        <Update key={revision.id} revision={revision} caps={caps} />
                    ))}
                </ol>
            )}
        </details>
    );
}

/** The latest updates of every unit: what each one changed, and what became of it. */
export function Updates({ units, caps }: { units: UnitSummary[]; caps: Caps }) {
    if (units.length === 0) {
        return null;
    }

    return (
        <section>
            <h2>Updates</h2>
            <p>What agents changed in each app, and whether you were asked. The latest 10 are shown.</p>
            {units.map((unit) => (
                <UnitUpdates key={unit.id} unit={unit} caps={caps} />
            ))}
        </section>
    );
}
