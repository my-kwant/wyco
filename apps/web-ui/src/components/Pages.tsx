import type { BoundaryAttestation, CapabilityDescriptor, DecisionRecord } from "@wyco/core";
import { useEffect, useState } from "react";
import { fetchAudit, type AppSummary, type PendingRequests, type SourceStatus } from "../api.js";
import { REACH_TITLE, factsOf, reachOf, traceLine } from "../describe.js";
import { Fields } from "./Disclosure.js";
import { Time } from "./Icon.js";
import { Updates } from "./Updates.js";

function CapabilityRow({
    cap,
    access,
}: {
    cap: CapabilityDescriptor;
    access: PendingRequests["agent_access"][string] | undefined;
}) {
    const [tier, setTier] = useState(cap.tier_order.at(-1) ?? "full");
    const agents =
        access === "deny"
            ? "Agents can't use it directly"
            : access
              ? `Agents get “${access.allow_tiers.join("”, “")}” without asking you`
              : null;
    return (
        <li className="capability">
            <strong>{cap.description || cap.id}</strong>
            {cap.tier_order.length > 1 && (
                <div className="tiers" role="group" aria-label="Disclosure level">
                    {cap.tier_order.map((t) => (
                        <button type="button" key={t} aria-pressed={t === tier} onClick={() => setTier(t)}>
                            {t.replace(/_/g, " ")}
                        </button>
                    ))}
                </div>
            )}
            {(cap.effect === "none" || cap.labels.includes("sensitive")) && <Fields cap={cap} tier={tier} />}
            <p className="faint">
                {[REACH_TITLE[reachOf(cap)], ...factsOf(cap), ...(agents ? [agents] : [])].join(". ")}.{" "}
                <code>{cap.id}</code>
            </p>
        </li>
    );
}

export function SourcesPage({
    sources,
    caps,
    access,
    attestation,
}: {
    sources: SourceStatus[];
    caps: ReadonlyMap<string, CapabilityDescriptor>;
    access: PendingRequests["agent_access"];
    attestation: BoundaryAttestation | null;
}) {
    const all = [...caps.values()];
    const ids = [...new Set([...sources.map((s) => s.id), ...all.map((c) => c.server_id)])].sort();
    return (
        <div className="page">
            <h1>Sources</h1>
            <p>
                Everything agents and their apps can ask wyco for. Pick a level to see which fields it
                passes on. Add sources in <code>wyco.yaml</code> and restart wyco.
            </p>
            {ids.length === 0 && <p className="faint">No sources are configured.</p>}
            {ids.map((id) => {
                const { error, missing_secrets: missing = [] } =
                    sources.find((s) => s.id === id) ?? {};
                return (
                    <section key={id}>
                        <h2>{id}</h2>
                        {error && <p className="bad">Couldn't start: {error}</p>}
                        {missing.map((name) => (
                            <p key={name}>
                                Needs <code>{name}</code>. Run <code>pnpm secret {name}</code> in a
                                terminal, then restart wyco.
                            </p>
                        ))}
                        <ul>
                            {all
                                .filter((c) => c.server_id === id)
                                .map((c) => (
                                    <CapabilityRow key={c.id} cap={c} access={access[c.id]} />
                                ))}
                        </ul>
                    </section>
                );
            })}
            {attestation && (
                <section>
                    <h2>What wyco can't see</h2>
                    <p>{attestation.ambient_warning}</p>
                </section>
            )}
        </div>
    );
}

export function HistoryPage({
    apps,
    caps,
    nameOf,
}: {
    apps: AppSummary[];
    caps: ReadonlyMap<string, CapabilityDescriptor>;
    nameOf: (appId: string) => string;
}) {
    const [records, setRecords] = useState<DecisionRecord[] | null>(null);
    const [error, setError] = useState(false);
    useEffect(() => {
        const load = () =>
            fetchAudit(200).then(
                (r) => {
                    setRecords(r.reverse());
                    setError(false);
                },
                () => setError(true),
            );
        void load();
        const timer = setInterval(load, 5000);
        return () => clearInterval(timer);
    }, []);
    return (
        <div className="page">
            <h1>History</h1>
            <Updates apps={apps} caps={caps} />
            <h2>Decisions</h2>
            <p>The latest 200 decisions, and which update of the app each one is about. Values are never recorded.</p>
            {error && <p className="bad">Couldn't load the history. Trying again.</p>}
            {records?.length === 0 && <p className="faint">Nothing has happened yet.</p>}
            {records && records.length > 0 && (
                <div className="scroll-x">
                    <table className="history">
                        <thead>
                            <tr>
                                <th>When</th>
                                <th>Who</th>
                                <th>What</th>
                                <th>Outcome</th>
                            </tr>
                        </thead>
                        <tbody>
                            {records.map((r) => (
                                <tr key={r.id}>
                                    <td>
                                        <Time at={r.at} />
                                    </td>
                                    <td>
                                        {r.actor === "app" ? nameOf(r.actor_id) : `Agent (${r.actor_id})`}
                                        {r.trace && <div className="faint">{traceLine(r.trace)}</div>}
                                    </td>
                                    <td>
                                        <code>{r.action}</code>
                                    </td>
                                    <td className={r.outcome === "denied" ? "bad" : undefined}>{r.outcome}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            )}
        </div>
    );
}
