import type { CapabilityDescriptor, ConfirmationMode, UnitManifest } from "@wyco/core";
import { runsPerCall } from "@wyco/core/shell";
import { useEffect, useState } from "react";
import { fetchAccess, type AccessOrigin, type TurnedOffPart, type UnitAccess, type UnitSummary } from "../api.js";
import {
    REACH_TITLE,
    accessOrigin,
    capabilitiesOf,
    dependsOnCaller,
    diffGrants,
    disclose,
    factsOf,
    humanField,
    quoted,
    reachOf,
    startLine,
    type UnitCapability,
    type GrantDiff,
    type Reach,
} from "../describe.js";

type Caps = ReadonlyMap<string, CapabilityDescriptor>;

/** Which fields a tier passes on, with the withheld ones blacked out. */
export function Fields({
    cap,
    tier,
}: {
    cap: CapabilityDescriptor | undefined;
    tier: string | undefined;
}) {
    const d = disclose(cap, tier);
    const lead = {
        full: "",
        fields: "",
        count: "Only how many there are.",
        exists: "Only whether there is anything.",
        unknown: `Unknown level “${tier ?? "full"}”.`,
    }[d.kind];
    return (
        <div className="fields">
            {lead && <p>{lead}</p>}
            {(d.shown.length > 0 || d.undeclared.length > 0) && (
                <ul aria-label="Included">
                    {[...d.shown, ...d.undeclared].map((f) => (
                        <li key={f}>{humanField(f)}</li>
                    ))}
                </ul>
            )}
            {d.hidden.length > 0 && (
                <ul className="withheld" aria-label="Withheld">
                    {d.hidden.map((f) => (
                        <li key={f}>
                            {humanField(f)} <i aria-hidden="true" />
                        </li>
                    ))}
                </ul>
            )}
        </div>
    );
}

const ASKS: Record<ConfirmationMode, string> = {
    none: "Runs without asking",
    per_invocation: "Asks you every time",
    typed_confirm: "Asks you to type its name every time",
};
const ASKS_FOR_CALLER = "Whether it asks you depends on the app that uses it. A call by an agent always does";

/** Turns an optional part of a unit off, or on again. */
type Turn = (id: string, isOn: boolean) => Promise<void>;

function Grant({
    diff: { grant, change, previousTier, previousAsks, isOff = false },
    manifest,
    cap,
    asks,
    origin,
    catalogue,
    onTurn,
}: {
    diff: GrantDiff;
    manifest: UnitManifest;
    cap: UnitCapability | undefined;
    asks: ConfirmationMode | undefined;
    origin: AccessOrigin | undefined;
    catalogue: Caps;
    /** Missing while the last choice is being saved. */
    onTurn?: Turn;
}) {
    const name = cap?.description ? quoted(cap.description) : grant.id;
    const title = (
        <div className="grant-title">
            <strong>{name}</strong>
            {change !== "same" && !isOff && <span className="change">{change === "new" ? "New" : "Changed"}</span>}
            {grant.optional && (
                <span className="switch">
                    <input
                        type="checkbox"
                        role="switch"
                        aria-label={`Allow ${name}`}
                        checked={!isOff}
                        onChange={() => void onTurn?.(grant.id, isOff)}
                    />
                </span>
            )}
        </div>
    );
    if (isOff) {
        return (
            <li className="grant" data-off>
                {title}
                <p className="faint">
                    You turned this off, and the app does without it. <code>{grant.id}</code>
                </p>
            </li>
        );
    }

    const allowedIn = origin && accessOrigin(origin);
    const starting = cap && startLine(cap, catalogue);
    const asking = asks && (dependsOnCaller(manifest, cap, asks) ? ASKS_FOR_CALLER : ASKS[asks]);
    const facts = [
        ...factsOf(cap),
        ...(grant.max_calls_per_minute ? [`At most ${grant.max_calls_per_minute} times a minute`] : []),
        ...(grant.input_constraints ? ["Its input is limited"] : []),
        ...(manifest.runs === "background" && !runsPerCall(manifest) && asks && asks !== "none"
            ? ["Won't work while wyco has to ask, because it runs in the background"]
            : []),
    ];
    return (
        <li className="grant" data-change={change}>
            {title}
            {previousTier && (
                <p>
                    Was {quoted(previousTier)}, now {quoted(grant.tier)}.
                </p>
            )}
            {previousAsks && asking && (
                <p>
                    {asking}. Before: {ASKS[previousAsks].toLowerCase()}.
                </p>
            )}
            {starting && <p>{starting}</p>}
            {/* What an action reports back only matters when it is private */}
            {(cap?.shape !== "action" || cap.labels.includes("sensitive")) && (
                <Fields cap={cap} tier={grant.tier} />
            )}
            <p className="faint">
                {[...(asking && !previousAsks ? [asking] : []), ...facts].map((f) => `${f}. `)}
                <code>{grant.id}</code>
            </p>
            {allowedIn && <p className="faint">{allowedIn}.</p>}
        </li>
    );
}

const ORDER: Reach[] = ["unknown", "changes", "outside", "private", "open", "wyco"];

/** Which update gave a unit its access. Extra detail: empty if it can't be loaded. */
export function useOrigins({ id, updated_at: updatedAt }: UnitSummary, isShown: boolean): AccessOrigin[] {
    const [origins, setOrigins] = useState<AccessOrigin[]>([]);
    useEffect(() => {
        if (!isShown) {
            return;
        }

        let isCurrent = true;
        fetchAccess(id).then(
            (latest) => {
                if (isCurrent) {
                    setOrigins(latest);
                }
            },
            () => {},
        );
        return () => {
            isCurrent = false;
        };
    }, [id, updatedAt, isShown]);
    return origins;
}

/** What a unit can reach, most consequential first, with changes since the last approval. */
export function Access({
    manifest,
    approved,
    access,
    approvedAccess = null,
    turnedOff = [],
    approvedTurnedOff = [],
    covered,
    catalogue,
    origins = [],
    onTurn,
}: {
    manifest: UnitManifest;
    approved: UnitManifest | null;
    access: UnitAccess[];
    /** What it may do now, to point out what an update changes. */
    approvedAccess?: UnitAccess[] | null;
    /** What the user turned off, which is in neither its manifest nor its access. */
    turnedOff?: TurnedOffPart[];
    approvedTurnedOff?: TurnedOffPart[];
    /** What says the same as a line further up, by ID. */
    covered?: ReadonlySet<string>;
    catalogue: Caps;
    /** Which update gave it each kind of access, when it already has it. */
    origins?: AccessOrigin[];
    onTurn: Turn;
}) {
    const [busy, setBusy] = useState(false);
    const turn: Turn = async (id, isOn) => {
        setBusy(true);
        await onTurn(id, isOn);
        setBusy(false);
    };
    const caps = capabilitiesOf([...access, ...turnedOff.map((part) => part.access)], catalogue);
    const { grants, removed } = diffGrants(
        approved,
        manifest,
        { before: approvedAccess, after: access },
        { before: approvedTurnedOff, after: turnedOff },
    );

    const sections = (shown: GrantDiff[]) =>
        ORDER.map((reach) => {
            const group = shown.filter((g) => reachOf(caps.get(g.grant.id)) === reach);
            if (group.length === 0) {
                return null;
            }
            return (
                <section key={reach}>
                    <h4>{REACH_TITLE[reach]}</h4>
                    <ul>
                        {group.map((g) => (
                            <Grant
                                key={g.grant.id}
                                diff={g}
                                manifest={manifest}
                                cap={caps.get(g.grant.id)}
                                asks={access.find(({ id }) => id === g.grant.id)?.asks}
                                origin={origins.find((o) => o.capability_id === g.grant.id)}
                                catalogue={catalogue}
                                onTurn={busy ? undefined : turn}
                            />
                        ))}
                    </ul>
                </section>
            );
        });
    const unchanged = approved ? grants.filter((g) => g.change === "same") : [];
    const asked = approved ? grants.filter((g) => g.change !== "same") : grants;
    const isCovered = ({ grant }: GrantDiff) => covered?.has(grant.id) ?? false;
    const repeated = asked.filter(isCovered);

    return (
        <div className="access">
            {grants.length === 0 && (
                <p>It has no access to your data or services. It only shows what the agent gave it.</p>
            )}
            {grants.some(({ grant }) => grant.optional) && (
                <p className="faint">You can turn off whatever has a switch, and the app does without it.</p>
            )}
            {sections(asked.filter((diff) => !isCovered(diff)))}
            {repeated.length > 0 && (
                <details>
                    <summary>Covered above ({repeated.length})</summary>
                    <div className="access">{sections(repeated)}</div>
                </details>
            )}
            {removed.length > 0 && (
                <section>
                    <h4>No longer used</h4>
                    <ul>
                        {removed.map(({ id }) => {
                            const description = catalogue.get(id)?.description;
                            return (
                                <li key={id} className="grant removed">
                                    {description ? quoted(description) : id}
                                </li>
                            );
                        })}
                    </ul>
                </section>
            )}
            {unchanged.length > 0 && (
                <details>
                    <summary>Access that stays the same ({unchanged.length})</summary>
                    <div className="access">{sections(unchanged)}</div>
                </details>
            )}
        </div>
    );
}
