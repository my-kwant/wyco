import type { ApprovalDecision, ApprovalRequest, CapabilityDescriptor } from "@wyco/core";
import { useState, type ReactNode } from "react";
import { decideRequest } from "../api.js";
import { reveal } from "../describe.js";
import { Fields } from "./Disclosure.js";
import { Value } from "./Value.js";

type Caps = ReadonlyMap<string, CapabilityDescriptor>;
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The look reserved for wyco itself. Nothing a unit or agent supplies is ever styled this way. */
export function Ask({ title, children }: { title: string; children: ReactNode }) {
    return (
        <section className="ask" aria-label={title}>
            <h3>{title}</h3>
            {children}
        </section>
    );
}

function wording(req: ApprovalRequest, unitName: string | undefined) {
    if (req.status === "awaiting_release") {
        return { title: "Give this result to the agent?", yes: "Give to agent", no: "Keep private" };
    }
    if (req.kind === "input") {
        return {
            title: `Let the agent change what ${unitName ?? req.target} shows?`,
            yes: "Allow change",
            no: "Don't allow",
        };
    }
    if (req.kind === "switch") {
        const { on } = req.input as { on: boolean };
        const verb = on ? "start" : "stop";
        return { title: `Let the agent ${verb} ${unitName ?? req.target}?`, yes: on ? "Start" : "Stop", no: "Don't allow" };
    }
    return req.kind === "unit_call"
        ? { title: `${unitName ?? req.actor_id} wants to do this`, yes: "Allow once", no: "Don't allow" }
        : { title: "Let the agent do this?", yes: "Allow once", no: "Don't allow" };
}

export function RequestCard({
    req,
    caps,
    unitName,
    usedBy,
    onDecided,
    onTune,
}: {
    req: ApprovalRequest;
    caps: Caps;
    unitName?: string;
    /** The view that a unit runs for, if it isn't the view itself. */
    usedBy?: string;
    /** Called after the daemon accepted the decision. */
    onDecided: (approved: boolean) => void;
    /** Shows where the user can say what a unit asks about. */
    onTune?: () => void;
}) {
    const [typed, setTyped] = useState("");
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const release = req.status === "awaiting_release";
    const needsTyped = !release && req.required === "typed_confirm";
    const isAboutUnit = req.kind === "input" || req.kind === "switch";
    const cap = isAboutUnit ? undefined : caps.get(req.target);
    const text = wording(req, unitName);
    // Exactly what leaves the daemon or takes effect if the user agrees
    const shown = release ? (req.payload as { value?: unknown } | undefined)?.value : req.input;
    const empty =
        !release && typeof shown === "object" && shown !== null && Object.keys(shown).length === 0;

    const decide = async (decision: ApprovalDecision) => {
        setBusy(true);
        setError(null);
        try {
            await decideRequest(
                req.id,
                release ? "release" : "confirmation",
                decision,
                needsTyped ? typed : undefined,
            );
            onDecided(decision === "approve");
        } catch (err) {
            setError(message(err));
        }
        setBusy(false);
    };

    return (
        <Ask title={text.title}>
            {!isAboutUnit && (
                <p>
                    {cap?.description ?? "wyco has no description for this."} <code>{req.target}</code>
                </p>
            )}
            {usedBy && <p>It runs for {usedBy}, and may have this from there.</p>}
            {!empty && req.kind !== "switch" && <Value value={shown} />}
            {release && cap && req.disclosure_tier_id && req.disclosure_tier_id !== "full" && (
                <details>
                    <summary>What was held back</summary>
                    <Fields cap={cap} tier={req.disclosure_tier_id} />
                </details>
            )}
            {(req.kind === "agent_call" || req.kind === "switch") && (
                <p className="quote">
                    {req.purpose ? <>The agent says: “{reveal(req.purpose)}”</> : "The agent gave no reason."}
                </p>
            )}
            {!release && (cap?.asks_when === "always" || (req.kind === "agent_call" && needsTyped)) && (
                <p>Its source wants you to agree each time, for example because it can't be undone.</p>
            )}
            {!release && req.labels.includes("external") && (
                <p>What you see here will be sent outside this computer.</p>
            )}
            {release && <p>Once the agent has it, wyco can't control where it goes.</p>}
            {needsTyped && (
                <label className="typed">
                    <span>
                        Type <code>{req.target}</code> to allow it
                    </span>
                    <input
                        value={typed}
                        onChange={(e) => setTyped(e.target.value)}
                        autoComplete="off"
                        spellCheck={false}
                    />
                </label>
            )}
            {error && <p role="alert">{error}</p>}
            {onTune && (
                <button type="button" className="link" onClick={onTune}>
                    Choose what it asks about
                </button>
            )}
            <div className="ask-actions">
                <button type="button" className="secondary" disabled={busy} onClick={() => void decide("decline")}>
                    {text.no}
                </button>
                <button
                    type="button"
                    disabled={busy || (needsTyped && typed.trim() !== req.target)}
                    onClick={() => void decide("approve")}
                >
                    {text.yes}
                </button>
            </div>
        </Ask>
    );
}
