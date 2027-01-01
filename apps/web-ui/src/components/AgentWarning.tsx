import type { CapabilityDescriptor } from "@wyco/core";
import { actionTitle, riskLine } from "../agentActions.js";
import { chooseForAgents, type AgentAction } from "../api.js";
import { useDecision } from "./useDecision.js";

/** Shows what agents may do for now that can do harm. No app can draw here, or make it go away. */
export function AgentWarning({
    risky,
    catalogue,
    onChanged,
}: {
    risky: readonly AgentAction[];
    catalogue: ReadonlyMap<string, CapabilityDescriptor>;
    onChanged: () => void;
}) {
    const { isBusy, error, decide } = useDecision(onChanged);
    const askAgain = () =>
        void decide(() =>
            chooseForAgents(
                risky.map(({ id }) => id),
                "ask",
            ),
        );
    return (
        <section className="agent-warning" aria-label="Agents">
            <div className="device-head">
                <strong>{riskLine(risky)}</strong>
                <button type="button" className="link" disabled={isBusy} onClick={askAgain}>
                    Ask me again
                </button>
            </div>
            <p>Without asking you, every connected agent can</p>
            <ul>
                {risky.map(({ id, source, reasons }) => (
                    <li key={id}>
                        {reasons.includes("sensitive") ? "send data out with" : "run"} {actionTitle(id, source, catalogue)}
                    </li>
                ))}
            </ul>
            {error && <p role="alert">{error}</p>}
        </section>
    );
}
