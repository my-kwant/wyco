import { unitTitle } from "@wyco/core/shell";
import { useState } from "react";
import { removeUnit, type UnitSummary } from "../api.js";
import { quoted } from "../describe.js";
import { Panel } from "./Panel.js";

/** Asks before a unit is deleted for good. */
export function RemovePanel({
    unit,
    users,
    onDone,
    onClose,
}: {
    unit: UnitSummary;
    /** The other units that use it. */
    users: UnitSummary[];
    /** Called once the unit is gone. */
    onDone: (name: string, filesDeleted: boolean) => Promise<void>;
    onClose: () => void;
}) {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const name = quoted(unitTitle(unit.id));

    const remove = async () => {
        setBusy(true);
        setError(null);
        try {
            await onDone(name, await removeUnit(unit));
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
            setBusy(false);
        }
    };

    return (
        <Panel
            title={`Remove ${name}?`}
            onClose={onClose}
            actions={
                <>
                    {error && <p role="alert">{error}</p>}
                    <div className="ask-actions">
                        <button type="button" className="secondary" onClick={onClose}>
                            Keep it
                        </button>
                        <button type="button" disabled={busy} onClick={() => void remove()}>
                            Remove
                        </button>
                    </div>
                </>
            }
        >
            <div className="review">
                {users.length > 0 && (
                    <p>
                        <strong>
                            {new Intl.ListFormat("en").format(users.map(({ id }) => unitTitle(id)))}
                        </strong>{" "}
                        can't work without it, and will stop too.
                    </p>
                )}
                <p>
                    This stops it and deletes it from this computer: its code, all its earlier versions,
                    what you allowed it, and its messages. You can't undo this.
                </p>
                <p>
                    History still shows what it did. Anything it changed through your sources stays as it is.
                </p>
                <p className="faint">
                    Its ID is <code>{unit.id}</code>.
                </p>
            </div>
        </Panel>
    );
}
