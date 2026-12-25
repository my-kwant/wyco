import type { CapabilityDescriptor } from "@wyco/core";
import { useEffect, useState } from "react";
import { fetchRevisions, type AppSummary, type RevisionSummary } from "../api.js";
import { changeLines, revisionOutcome } from "../describe.js";
import { Time } from "./Icon.js";

type Caps = ReadonlyMap<string, CapabilityDescriptor>;

function Update({ revision, caps }: { revision: RevisionSummary; caps: Caps }) {
    const lines = changeLines(revision, (id) => caps.get(id)?.description || id);

    return (
        <li className="update" data-status={revision.status}>
            <div>
                <strong>Update {revision.number}</strong>
                {revision.version && <span className="faint">version {revision.version}</span>}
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

function AppUpdates({ app, caps }: { app: AppSummary; caps: Caps }) {
    const [isOpen, setIsOpen] = useState(false);
    const [revisions, setRevisions] = useState<RevisionSummary[] | null>(null);
    const [failed, setFailed] = useState(false);

    // Loaded when opened, and again when the app changes
    useEffect(() => {
        if (!isOpen) {
            return;
        }

        let isCurrent = true;
        fetchRevisions(app.id).then(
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
    }, [app.id, app.updated_at, isOpen]);

    return (
        <details onToggle={(event) => setIsOpen(event.currentTarget.open)}>
            <summary>{app.manifest.name}</summary>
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

/** The latest updates of every app: what each one changed, and what became of it. */
export function Updates({ apps, caps }: { apps: AppSummary[]; caps: Caps }) {
    if (apps.length === 0) {
        return null;
    }

    return (
        <section>
            <h2>App updates</h2>
            <p>What agents changed in each app, and whether you were asked. The latest 10 are shown.</p>
            {apps.map((app) => (
                <AppUpdates key={app.id} app={app} caps={caps} />
            ))}
        </section>
    );
}
