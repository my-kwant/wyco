import { useState } from "react";
import { removeApp, type AppSummary } from "../api.js";
import { quoted } from "../describe.js";
import { Panel } from "./Panel.js";

/** Asks before an app is deleted for good. */
export function RemovePanel({
    app,
    onDone,
    onClose,
}: {
    app: AppSummary;
    /** Called once the app is gone. */
    onDone: (name: string, filesDeleted: boolean) => Promise<void>;
    onClose: () => void;
}) {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    // Not the name in an update that waits: an agent could give an app that is in use another one
    const name = quoted((app.approved_manifest ?? app.manifest).name, 60);

    const remove = async () => {
        setBusy(true);
        setError(null);
        try {
            await onDone(name, await removeApp(app));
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
                            Remove app
                        </button>
                    </div>
                </>
            }
        >
            <div className="review">
                <p>
                    This stops the app and deletes it from this computer: its code, all its earlier versions,
                    what you allowed it, and its messages. You can't undo this.
                </p>
                <p>
                    History still shows what it did. Anything it changed through your sources stays as it is.
                </p>
                <p className="faint">
                    Its ID is <code>{app.id}</code>.
                </p>
            </div>
        </Panel>
    );
}
