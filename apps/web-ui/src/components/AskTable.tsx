import type { AskReason, CapabilityDescriptor, UnitManifest } from "@wyco/core";
import { runsPerCall } from "@wyco/core/shell";
import { useState } from "react";
import type { UnitAccess } from "../api.js";
import { ASK_TITLE, UNASKED_MEANS, askRules, quoted } from "../describe.js";

/** What wyco asks about before the calls of a unit. The user can switch each part off, and on again. */
export function AskTable({
    manifest,
    access,
    unasked,
    catalogue,
    onChange,
}: {
    manifest: UnitManifest;
    access: readonly UnitAccess[];
    unasked: readonly AskReason[];
    catalogue: ReadonlyMap<string, CapabilityDescriptor>;
    onChange: (unasked: AskReason[]) => void | Promise<void>;
}) {
    const [busy, setBusy] = useState(false);
    const rules = askRules(access, unasked);
    if (rules.length === 0) {
        return null;
    }

    if (runsPerCall(manifest)) {
        return <p className="faint">It runs for what uses it. Choose there what wyco asks you about.</p>;
    }

    const change = async (reason: AskReason, isAsked: boolean) => {
        setBusy(true);
        await onChange(isAsked ? [...unasked, reason] : unasked.filter((other) => other !== reason));
        setBusy(false);
    };

    return (
        <section className="ask-table">
            <h4>wyco asks you before</h4>
            {manifest.runs === "background" && (
                <p className="faint">
                    It runs in the background, where wyco can't ask yet. What is switched on here fails instead.
                </p>
            )}
            <ul>
                {rules.map(({ reason, ids, isAsked }) => (
                    <li key={reason}>
                        <label className="switch">
                            <input
                                type="checkbox"
                                role="switch"
                                checked={isAsked}
                                disabled={busy}
                                onChange={() => void change(reason, isAsked)}
                            />
                            {ASK_TITLE[reason]}
                        </label>
                        <p className="faint">
                            {ids.map((id) => {
                                const description = catalogue.get(id)?.description;
                                return description ? quoted(description, 80) : id;
                            }).join(", ")}
                        </p>
                        {!isAsked && <p className="unasked">{UNASKED_MEANS[reason]}</p>}
                    </li>
                ))}
            </ul>
        </section>
    );
}
