import type { BoundaryAttestation, CapabilityDescriptor, DecisionRecord } from "@wyco/core";
import { unitTitle } from "@wyco/core/shell";
import { useEffect, useState } from "react";
import { fetchAudit, type PendingRequests, type SourceStatus, type UnitSummary } from "../api.js";
import { REACH_TITLE, factsOf, reachOf, whoDecided } from "../describe.js";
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
            {sources.length === 0 && <p className="faint">No sources are configured.</p>}
            {ids.map((id) => {
                const source = sources.find((s) => s.id === id);
                const missing = source?.missing_secrets ?? [];
                return (
                    <section key={id}>
                        <h2>{id === "core" ? "wyco itself" : id}</h2>
                        {source?.error && <p className="bad">Couldn't start: {source.error}</p>}
                        {source?.stopped && (
                            <p className="bad">
                                Stopped. The next call to it starts it again. Reason: {source.stopped}
                            </p>
                        )}
                        {source?.privacy_unknown && (
                            <p>
                                You haven't said whether this returns private data, so wyco treats it as
                                private. Write <code>private: true</code> or <code>private: false</code>{" "}
                                under <code>{id}</code> in <code>wyco.yaml</code>, then restart wyco.
                            </p>
                        )}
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

function Decision({
    record,
    nameOf,
}: {
    record: DecisionRecord;
    nameOf: (unitId: string, installationId: string | undefined) => string;
}) {
    const { who, lines } = whoDecided(record, nameOf);

    return (
        <tr>
            <td>
                <Time at={record.at} />
            </td>
            <td>
                {who}
                {lines.map((line) => (
                    <div key={line} className="faint">
                        {line}
                    </div>
                ))}
            </td>
            <td>
                <code>{record.action}</code>
            </td>
            <td className={record.outcome === "denied" ? "bad" : undefined}>{record.outcome}</td>
        </tr>
    );
}

export function HistoryPage({
    units,
    caps,
}: {
    units: UnitSummary[];
    caps: ReadonlyMap<string, CapabilityDescriptor>;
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

    const nameOf = (unitId: string, installationId: string | undefined) => {
        const isSame = units.some((u) => u.id === unitId && u.installation_id === installationId);
        return isSame ? unitTitle(unitId) : `${unitTitle(unitId)} (removed)`;
    };
    return (
        <div className="page">
            <h1>History</h1>
            <Updates units={units} caps={caps} />
            <h2>Decisions</h2>
            <p>
                The latest 200 decisions, who made each one, and which update it is about. Values are
                never recorded.
            </p>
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
                                <Decision key={r.id} record={r} nameOf={nameOf} />
                            ))}
                        </tbody>
                    </table>
                </div>
            )}
        </div>
    );
}
