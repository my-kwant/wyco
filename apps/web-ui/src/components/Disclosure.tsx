import type {
    ApplicationManifest,
    CapabilityDescriptor,
    ConfirmationMode,
} from "@wyco/core";
import {
    REACH_TITLE,
    accessOrigin,
    capabilitiesOf,
    diffGrants,
    disclose,
    factsOf,
    humanField,
    quoted,
    reachOf,
    type AppCapability,
    type GrantDiff,
    type Reach,
} from "../describe.js";
import type { AccessOrigin, AppAccess } from "../api.js";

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

function Grant({
    diff: { grant, change, previousTier, previousAsks },
    cap,
    asks,
    origin,
}: {
    diff: GrantDiff;
    cap: AppCapability | undefined;
    asks: ConfirmationMode | undefined;
    origin: AccessOrigin | undefined;
}) {
    const allowedIn = origin && accessOrigin(origin);
    const facts = [
        ...factsOf(cap),
        ...(grant.max_calls_per_minute ? [`At most ${grant.max_calls_per_minute} times a minute`] : []),
        ...(grant.input_constraints ? ["Its input is limited"] : []),
        ...(grant.used_by.includes("watcher") && asks && asks !== "none"
            ? ["Won't work in the background, because it has to ask"]
            : []),
    ];
    return (
        <li className="grant" data-change={change}>
            <div className="grant-title">
                <strong>{cap?.description ? quoted(cap.description) : grant.id}</strong>
                {change !== "same" && (
                    <span className="change">{change === "new" ? "New" : "Changed"}</span>
                )}
            </div>
            {previousTier && (
                <p>
                    Was {quoted(previousTier)}, now {quoted(grant.tier)}.
                </p>
            )}
            {previousAsks && asks && (
                <p>
                    {ASKS[asks]}. Before: {ASKS[previousAsks].toLowerCase()}.
                </p>
            )}
            {/* What an action reports back only matters when it is private */}
            {(!cap || cap.effect === "none" || cap.labels.includes("sensitive")) && (
                <Fields cap={cap} tier={grant.tier} />
            )}
            <p className="faint">
                {[...(asks && !previousAsks ? [ASKS[asks]] : []), ...facts].map((f) => `${f}. `)}
                <code>{grant.id}</code>
            </p>
            {allowedIn && <p className="faint">{allowedIn}.</p>}
        </li>
    );
}

const ORDER: Reach[] = ["unknown", "changes", "outside", "private", "open"];

/** What a program can reach, most consequential first, with changes since the last approval. */
export function Access({
    manifest,
    approved,
    access,
    approvedAccess = null,
    catalogue,
    origins = [],
}: {
    manifest: ApplicationManifest;
    approved: ApplicationManifest | null;
    access: AppAccess[];
    /** What it may do now, to point out what an update changes. */
    approvedAccess?: AppAccess[] | null;
    catalogue: Caps;
    /** Which update gave it each kind of access, when it already has it. */
    origins?: AccessOrigin[];
}) {
    const caps = capabilitiesOf(access, catalogue);
    const { grants, removed } = diffGrants(approved, manifest, {
        before: approvedAccess,
        after: access,
    });

    const sections = (shown: GrantDiff[]) =>
        ORDER.map((reach) => {
            const group = shown.filter((g) => reachOf(caps.get(g.grant.id)) === reach);
            if (group.length === 0) return null;
            return (
                <section key={reach}>
                    <h4>{REACH_TITLE[reach]}</h4>
                    <ul>
                        {group.map((g) => (
                            <Grant
                                key={g.grant.id}
                                diff={g}
                                cap={caps.get(g.grant.id)}
                                asks={access.find(({ id }) => id === g.grant.id)?.asks}
                                origin={origins.find((o) => o.capability_id === g.grant.id)}
                            />
                        ))}
                    </ul>
                </section>
            );
        });
    const unchanged = approved ? grants.filter((g) => g.change === "same") : [];

    return (
        <div className="access">
            {grants.length === 0 && (
                <p>It has no access to your data or services. It only shows what the agent gave it.</p>
            )}
            {sections(approved ? grants.filter((g) => g.change !== "same") : grants)}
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
