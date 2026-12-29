import type {
    ApplicationManifest,
    CapabilityDescriptor,
    ConfirmationMode,
    DecisionRecord,
    JsonSchema,
    ManifestCapabilityGrant,
    RevisionTrace,
} from "@wyco/core";
import type { AccessOrigin, AppAccess, AppSummary, RevisionSummary } from "./api.js";

/** Plain-language and field-level descriptions of what a capability discloses. */

const isObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Dotted paths of every leaf in an output schema. Arrays add no segment, as in FieldMask paths. A part
 * with a choice, such as "an object or null", has the leaves of each.
 */
export function leafFields(schema: JsonSchema, prefix = ""): string[] {
    if (isObject(schema.items)) return leafFields(schema.items, prefix);
    if (isObject(schema.properties) && Object.keys(schema.properties).length > 0) {
        return Object.entries(schema.properties).flatMap(([key, child]) =>
            leafFields(isObject(child) ? child : {}, prefix ? `${prefix}.${key}` : key),
        );
    }
    const options = [schema.anyOf, schema.oneOf].flat().filter(isObject).filter(({ type }) => type !== "null");
    if (options.length > 0) {
        return [...new Set(options.flatMap((option) => leafFields(option, prefix)))];
    }
    return prefix ? [prefix] : [];
}

export interface Disclosure {
    kind: "full" | "fields" | "count" | "exists" | "unknown";
    shown: string[];
    hidden: string[];
    /** Fields this tier names that the schema does not declare. Never omitted from view. */
    undeclared: string[];
}

export function disclose(cap: CapabilityDescriptor | undefined, tierId = "full"): Disclosure {
    const tier = cap?.tiers[tierId];
    if (!cap || !tier) return { kind: "unknown", shown: [], hidden: [], undeclared: [] };
    const all = leafFields(cap.output_schema);
    if ("reduce" in tier) {
        return tier.reduce === "full"
            ? { kind: "full", shown: all, hidden: [], undeclared: [] }
            : { kind: tier.reduce, shown: [], hidden: all, undeclared: [] };
    }
    const masks = tier.fields.map((f) => f.replaceAll("[]", ""));
    const covers = (mask: string, field: string) => field === mask || field.startsWith(`${mask}.`);
    return {
        kind: "fields",
        shown: all.filter((f) => masks.some((m) => covers(m, f))),
        hidden: all.filter((f) => !masks.some((m) => covers(m, f))),
        undeclared: masks.filter((m) => !all.some((f) => covers(m, f))),
    };
}

/** "hours.windKmh" -> "hours › wind kmh" */
export function humanField(path: string): string {
    return path
        .split(".")
        .map((s) => s.replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").toLowerCase())
        .join(" › ");
}

/** A capability as one app may use it. */
export type AppCapability = CapabilityDescriptor & { isOffline?: boolean };

/**
 * The capabilities of an app, with the meaning that wyco enforces. The catalogue only adds the words
 * for them, and which fields there are that the app doesn't get.
 */
export function capabilitiesOf(
    access: readonly AppAccess[],
    catalogue: ReadonlyMap<string, CapabilityDescriptor>,
): Map<string, AppCapability> {
    return new Map(
        access.map(({ id, shape, labels, effect, tier, shows, output_schema }) => {
            const listed = catalogue.get(id);
            const known = listed ?? {
                id,
                server_id: "",
                description: "",
                input_schema: {},
                output_schema,
                attested: true,
                isOffline: true,
            };
            return [
                id,
                { ...known, shape, labels, effect, tiers: { [tier]: shows }, tier_order: [tier] },
            ];
        }),
    );
}

export type Reach = "changes" | "outside" | "private" | "open" | "unknown";

/** The most consequential thing about a capability, for grouping. */
export function reachOf(cap: CapabilityDescriptor | undefined): Reach {
    if (!cap) return "unknown";
    if (cap.effect !== "none") return "changes";
    if (cap.labels.includes("external")) return "outside";
    if (cap.labels.includes("sensitive")) return "private";
    return "open";
}

export const REACH_TITLE: Record<Reach, string> = {
    changes: "Change things",
    outside: "Contact services outside this computer",
    private: "Read your private data",
    open: "Read other data",
    unknown: "Use something wyco can't find",
};

/** Everything the group heading does not already say. */
export function factsOf(cap: AppCapability | undefined): string[] {
    if (!cap) return ["Its source is not running, so wyco can't describe it"];
    const reach = reachOf(cap);
    return [
        ...(cap.effect === "destructive" ? ["May not be undoable"] : []),
        ...(reach !== "outside" && cap.labels.includes("external")
            ? ["Its input leaves this computer"]
            : []),
        ...(reach !== "private" && cap.labels.includes("sensitive") ? ["Returns private data"] : []),
        ...(cap.labels.includes("untrusted") ? ["Returns text written by others"] : []),
        ...(cap.attested ? [] : ["Described by its server, not checked"]),
        ...(cap.isOffline ? ["Its source doesn't offer it right now"] : []),
    ];
}

/** One short line for a view's title bar. */
export function reachSummary(
    manifest: ApplicationManifest,
    caps: ReadonlyMap<string, AppCapability>,
): string {
    const reaches = new Set<Reach>();
    for (const g of manifest.capabilities) {
        const cap = caps.get(g.id);
        reaches.add(reachOf(cap));
        if (cap?.labels.includes("sensitive")) reaches.add("private");
        if (cap?.labels.includes("external")) reaches.add("outside");
        if (cap?.isOffline) reaches.add("unknown");
    }
    const parts = [
        reaches.has("private") && "private data",
        reaches.has("outside") && "outside services",
        reaches.has("changes") && "can make changes",
        reaches.has("unknown") && "missing source",
    ].filter(Boolean) as string[];
    if (parts.length === 0) return manifest.capabilities.length ? "No private data" : "No access";
    const text = parts.join(", ");
    return text[0]!.toUpperCase() + text.slice(1);
}

export type GrantChange = "new" | "changed" | "same";

export interface GrantDiff {
    grant: ManifestCapabilityGrant;
    change: GrantChange;
    previousTier?: string;
    /** Set when its calls will ask something else, which can be because of other access. */
    previousAsks?: ConfirmationMode;
}

/** What the user is told about a capability. A field that its source added is not a change to it. */
function meaningOf(access: readonly AppAccess[] | null, id: string): string | undefined {
    const use = access?.find((other) => other.id === id);
    return use && JSON.stringify({ ...use, output_schema: undefined });
}

/** Compares grants with the approved manifest. On a first install nothing is marked as new. */
export function diffGrants(
    approved: ApplicationManifest | null,
    next: ApplicationManifest,
    access: { before: readonly AppAccess[] | null; after: readonly AppAccess[] } = { before: null, after: [] },
): { grants: GrantDiff[]; removed: ManifestCapabilityGrant[] } {
    const before = new Map(approved?.capabilities.map((g) => [g.id, g]));
    const after = new Set(next.capabilities.map((g) => g.id));
    return {
        grants: next.capabilities.map((grant) => {
            const prev = before.get(grant.id);
            if (!approved) return { grant, change: "same" };
            if (!prev) return { grant, change: "new" };

            const isSameMeaning = meaningOf(access.before, grant.id) === meaningOf(access.after, grant.id);
            if (isSameMeaning && JSON.stringify(prev) === JSON.stringify(grant)) {
                return { grant, change: "same" };
            }

            const [previousAsks, asks] = [access.before, access.after].map(
                (uses) => uses?.find(({ id }) => id === grant.id)?.asks,
            );
            const asksElse = previousAsks !== undefined && previousAsks !== asks;
            return {
                grant,
                change: "changed",
                ...(prev.tier !== grant.tier ? { previousTier: prev.tier } : {}),
                ...(asksElse ? { previousAsks } : {}),
            };
        }),
        removed: approved?.capabilities.filter((g) => !after.has(g.id)) ?? [],
    };
}

/** Why an app that is in the list can't be opened. */
export function whyClosed({ manifest, ...app }: AppSummary): string {
    if (app.paused_by.length > 0) {
        return `${manifest.name} is paused, because a source changed: ${app.paused_by.join("; ")}. Its agent can send you a version that fits.`;
    }
    if (app.last_update_declined) {
        return `You declined ${manifest.name}. Its agent can send you a new version.`;
    }
    if (app.approval_lost) {
        return `wyco no longer has a record of what you allowed ${manifest.name}, so it has stopped. To allow it again, restart wyco with all of its sources connected, or have its agent send a new version.`;
    }
    return `${manifest.name} isn't finished yet. Its agent still has to submit working code.`;
}

const INVISIBLE =
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]|\udb40[\udc00-\udfff]/g;

/** Makes characters that could hide or reorder text visible, so a preview shows what is there. */
export function reveal(text: string): string {
    return text.replace(INVISIBLE, (c) => `⟨U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟩`);
}

/**
 * Words of an agent or a source inside a sentence of wyco's. Double quotation marks within them
 * become single ones, so they can't end the quotation early and go on in wyco's name.
 */
export function quoted(text: string, maxLength = Infinity): string {
    const words = text.replace(/["“”„‟«»❝❞〝〞〟＂]/g, "'").trim();
    return `“${reveal(words.length > maxLength ? `${words.slice(0, maxLength)}…` : words)}”`;
}

/** What became of a request that the user is still reading. */
export function sinceRead(read: AppSummary, latest: AppSummary | undefined): "same" | "changed" | "gone" {
    if (!latest) {
        return "gone";
    }
    return latest.approval_digest === read.approval_digest ? "same" : "changed";
}

/** What became of an update, in one line. */
export function revisionOutcome({ status, decision, origin }: RevisionSummary): string {
    const byUser = decision?.by === "user";
    let allowed = byUser ? "You allowed it." : "It needed no more access, so you weren't asked.";
    if (origin === "imported") {
        allowed = "You allowed it before wyco kept a list of updates.";
    }

    switch (status) {
        case "active":
            return `In use now. ${allowed}`;
        case "previous":
            return `Used before. ${allowed}`;
        case "waiting":
            return "Waiting for you to decide.";
        case "declined":
            return "You declined it. It never ran.";
        case "replaced":
            return "A newer update took its place before you decided. It never ran.";
        case "unfinished":
            return "The agent never finished it. It never ran.";
        case "outdated":
            return "What it uses has changed since, so it no longer waits for you. It never ran.";
    }
}

/** Which update gave an app its access to something. */
export function accessOrigin({ granted_by: update }: AccessOrigin): string | null {
    if (!update) {
        return null;
    }
    if (update.decision?.by !== "user") {
        return `Part of the app since update ${update.number}`;
    }

    const on = new Date(update.decision.at).toLocaleDateString([], { month: "short", day: "numeric" });
    return `You allowed this in update ${update.number}, on ${on}`;
}

function nameActor(
    { actor, actor_id }: Pick<DecisionRecord, "actor" | "actor_id">,
    nameOf: (appId: string) => string,
): string {
    switch (actor) {
        case "user":
            return "You";
        case "policy":
            return "wyco";
        case "app":
            return nameOf(actor_id);
        case "agent":
            return `Agent (${reveal(actor_id)})`;
    }
}

/** Which version of an app a record is about, and which one gave it the access it used. */
function traceLine({ revision_id, revision_number, access_from: from }: RevisionTrace): string {
    if (!from || from.revision_id === revision_id) {
        return `Update ${revision_number}`;
    }
    return `Update ${revision_number}, access from update ${from.revision_number}`;
}

/** Who made a decision, and below it who had asked and which app it is about. */
export function whoDecided(
    record: DecisionRecord,
    /** Another app may have the ID by now, so this also gets which one it was, if that is known. */
    nameOfInstalled: (appId: string, installationId: string | undefined) => string,
): { who: string; lines: string[] } {
    const { actor, outcome, requested_by: requester, trace } = record;
    const nameOf = (appId: string) => nameOfInstalled(appId, trace?.installation_id);
    const lines: string[] = [];

    if (actor === "policy" && outcome === "granted") {
        lines.push("You weren't asked");
    }
    if (requester) {
        lines.push(`Requested by ${requester.actor === "user" ? "you" : nameActor(requester, nameOf)}`);
    }
    if (trace) {
        const isNamed = actor === "app" || requester?.actor === "app";
        const update = traceLine(trace);
        lines.push(isNamed ? update : `${nameOf(trace.app_id)}: ${update}`);
    }
    return { who: nameActor(record, nameOf), lines };
}

const COMPONENT_NAMES: Record<string, string> = {
    view: "what you see",
    watcher: "its background program",
};

/** What an update changed, one line each. */
export function changeLines(revision: RevisionSummary, labelOf: (capabilityId: string) => string): string[] {
    const { changes, version, view_check: viewCheck } = revision;
    const lines: string[] = [];

    if (version === null) {
        lines.push("Its saved files are damaged, so wyco won't run it.");
    }
    if (changes) {
        lines.push(...changes.reasons);
        lines.push(...changes.removed.map((id) => `No longer uses: ${labelOf(id)}`));

        if (changes.components.length > 0) {
            const names = changes.components.map((name) => COMPONENT_NAMES[name] ?? name);
            lines.push(`New code for ${names.join(" and ")}`);
        }
    }
    if (viewCheck === "not_checked") {
        lines.push("wyco couldn't test its view");
    }
    return lines;
}
