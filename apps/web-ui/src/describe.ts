import type {
    AskReason,
    CapabilityDescriptor,
    ConfirmationMode,
    DecisionRecord,
    Grant,
    JsonSchema,
    RevisionTrace,
    UnitManifest,
} from "@wyco/core";
import { confirmationMode, readableName, runsPerCall, unitTitle } from "@wyco/core/shell";
import type {
    AgentChoice,
    AccessOrigin,
    DevicePriority,
    DeviceRequest,
    DeviceStatus,
    Handover,
    RevisionSummary,
    TurnedOffPart,
    UnitAccess,
    UnitSummary,
} from "./api.js";

/** Plain-language and field-level descriptions of what a capability discloses. */

const isObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Dotted paths of every leaf in an output schema. Arrays add no segment, as in FieldMask paths. A part
 * with a choice, such as "an object or null", has the leaves of each.
 */
export function leafFields(schema: JsonSchema, prefix = ""): string[] {
    if (isObject(schema.items)) {
        return leafFields(schema.items, prefix);
    }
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
    if (!cap || !tier) {
        return { kind: "unknown", shown: [], hidden: [], undeclared: [] };
    }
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

/** Units that names in code can't contain, by what stands there instead. */
const UNIT_SIGNS: readonly [RegExp, string][] = [
    [/\b(temp|temperature) c$/, "$1 °C"],
    [/\b(temp|temperature) f$/, "$1 °F"],
    [/ pct$/, " %"],
    [/ kmh$/, " km/h"],
];

/** "hours.windKmh" -> "hours › wind km/h" */
export function humanField(path: string): string {
    const readable = (name: string) =>
        UNIT_SIGNS.reduce((text, [end, sign]) => text.replace(end, sign), readableName(name));
    return path.split(".").map(readable).join(" › ");
}

/**
 * What a unit can use, by ID: capabilities, and the other units. Those are described here, because the
 * catalogue only has what the sources offer.
 */
export function withUnits(
    catalogue: ReadonlyMap<string, CapabilityDescriptor>,
    units: readonly UnitSummary[],
): Map<string, CapabilityDescriptor> {
    const all = new Map(catalogue);
    for (const { id, manifest: { purpose, input, output } } of units) {
        if (output) {
            all.set(id, {
                id,
                server_id: "units",
                description: `${unitTitle(id)}: ${purpose}`,
                shape: output.shape,
                labels: [],
                input_schema: input ?? {},
                output_schema: output.schema,
                tiers: { full: { reduce: "full" } },
                tier_order: ["full"],
                attested: true,
            });
        }
    }
    return all;
}

/** What waits for the user: one entry for each decision, with all the units that it covers. */
export function reviewsOf(units: readonly UnitSummary[]): UnitSummary[][] {
    const byId = new Map(units.map((unit) => [unit.id, unit]));
    const covered = new Set<string>();
    return units.flatMap(({ id, decided_with: together }) => {
        if (together.length === 0 || covered.has(id)) {
            return [];
        }
        together.forEach((other) => covered.add(other));
        return [together.flatMap((other) => byId.get(other) ?? [])];
    });
}

/** The unit to name first in a question about several: the one that uses the others. */
export function mainOf(review: readonly UnitSummary[]): UnitSummary {
    return review.at(-1)!;
}

/** The daemon starts these reasons like this. Then nothing else about the access has changed. */
export function isNewCode(reason: string): boolean {
    return reason.startsWith("New code, ");
}

export function asksOnlyAboutCode(review: readonly UnitSummary[]): boolean {
    const reasons = review.flatMap((unit) => unit.escalation_reasons);
    return reasons.length > 0 && reasons.every(isNewCode) && review.every((unit) => unit.approved_manifest);
}

/** What is asked about each decision, where the names of the units come first. */
export function reviewLine(review: readonly UnitSummary[]): string {
    const isOne = review.length === 1;
    if (review.some((unit) => unit.paused_by.length > 0)) {
        return isOne ? "is paused until you decide" : "are paused until you decide";
    }
    if (asksOnlyAboutCode(review)) {
        return isOne ? "has new code" : "have new code";
    }
    if (review.some((unit) => unit.approved_manifest)) {
        return isOne ? "wants different access" : "want different access";
    }
    return isOne ? "is waiting for your approval" : "are waiting for your approval";
}

/** "A", "A and B", or "A and 2 more", with the main one first. */
export function namesOf(review: readonly UnitSummary[], show = (title: string) => title): string {
    const [first, ...others] = [...review].reverse().map(({ id }) => show(unitTitle(id)));
    if (others.length > 1) {
        return `${first} and ${others.length} more`;
    }
    return [first, ...others].join(" and ");
}

/** A capability as one unit may use it. */
export type UnitCapability = CapabilityDescriptor & Pick<UnitAccess, "start" | "changes"> & { isOffline?: boolean };

/**
 * The capabilities of a unit, with the meaning that wyco enforces. The catalogue only adds the words
 * for them, and which fields there are that the unit doesn't get.
 */
export function capabilitiesOf(
    access: readonly UnitAccess[],
    catalogue: ReadonlyMap<string, CapabilityDescriptor>,
): Map<string, UnitCapability> {
    return new Map(
        access.map(({ id, shape, labels, asks_when, tier, start, changes, shows, output_schema }) => {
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
                { ...known, shape, labels, asks_when, start, changes, tiers: { [tier]: shows }, tier_order: [tier] },
            ];
        }),
    );
}

export type Reach = "changes" | "outside" | "private" | "open" | "wyco" | "unknown";

/** The most consequential thing about a capability, for grouping. */
export function reachOf(cap: CapabilityDescriptor | undefined): Reach {
    if (!cap) {
        return "unknown";
    }
    if (cap.server_id === "core") {
        return "wyco";
    }
    if (cap.asks_when !== undefined) {
        return "changes";
    }
    if (cap.labels.includes("external")) {
        return "outside";
    }
    if (cap.labels.includes("sensitive")) {
        return "private";
    }
    return "open";
}

export const REACH_TITLE: Record<Reach, string> = {
    changes: "Change things",
    outside: "Contact services outside this computer",
    private: "Read your private data",
    open: "Read other data",
    wyco: "Send you messages",
    unknown: "Use something wyco can't find",
};

/** Everything the group heading does not already say. */
export function factsOf(cap: UnitCapability | undefined): string[] {
    if (!cap) {
        return ["Its source is not running, so wyco can't describe it"];
    }
    const reach = reachOf(cap);
    return [
        ...(reach === "changes" && cap.asks_when === "never" ? ["Never has to ask"] : []),
        ...(cap.asks_when === "always" ? ["Asks you each time"] : []),
        ...(reach !== "outside" && cap.labels.includes("external")
            ? ["Its input leaves this computer"]
            : []),
        ...(reach !== "private" && cap.labels.includes("sensitive") ? ["Returns private data"] : []),
        ...(cap.labels.includes("untrusted") ? ["Returns text written by others"] : []),
        ...(cap.attested ? [] : ["Described by its server, not checked"]),
        ...(cap.isOffline ? ["Its source doesn't offer it right now"] : []),
    ];
}

/** Whether a unit may start a program, and what comes of that. Null if following it is all there is to it. */
export function startLine(
    { id, start, changes = [] }: UnitCapability,
    catalogue: ReadonlyMap<string, CapabilityDescriptor>,
): string | null {
    const name = unitTitle(id);
    if (start === undefined) {
        return null;
    }
    if (!start) {
        return `Reads ${name} while it runs, and can't start it.`;
    }
    const named = changes.map((change) => nameOfCall(change, catalogue));
    return named.length > 0
        ? `Can start ${name}, which can then do this: ${named.join(", ")}.`
        : `Can start ${name}.`;
}

/**
 * Whether only the caller of a unit decides if this asks: the unit has a run for each call, and it
 * could send or change something with what the caller read.
 */
export function dependsOnCaller(
    manifest: UnitManifest,
    cap: UnitCapability | undefined,
    asks: ConfirmationMode,
): boolean {
    const couldAsk = cap !== undefined && (cap.asks_when === "tainted" || cap.labels.includes("external"));
    return runsPerCall(manifest) && asks === "none" && couldAsk;
}

/** One short line for a view's title bar. */
export function reachSummary(
    manifest: UnitManifest,
    caps: ReadonlyMap<string, UnitCapability>,
): string {
    const reaches = new Set<Reach>();
    for (const id of Object.keys(manifest.uses)) {
        const cap = caps.get(id);
        reaches.add(reachOf(cap));
        if (cap?.labels.includes("sensitive")) {
            reaches.add("private");
        }
        if (cap?.labels.includes("external")) {
            reaches.add("outside");
        }
        if (cap?.isOffline) {
            reaches.add("unknown");
        }
    }
    const parts = [
        reaches.has("private") && "private data",
        reaches.has("outside") && "outside services",
        reaches.has("changes") && "can make changes",
        reaches.has("unknown") && "missing source",
    ].filter(Boolean) as string[];
    if (parts.length === 0) {
        return Object.keys(manifest.uses).length > 0 ? "No private data" : "No access";
    }
    const text = parts.join(", ");
    return text[0]!.toUpperCase() + text.slice(1);
}

export const ASK_TITLE: Record<AskReason, string> = {
    untrusted: "Actions that text from outside could be behind",
    sensitive: "Sending something that could have private data in it",
    always: "Actions that always ask",
    confirm: "What its agent wants you to confirm",
};

/** What the user takes on by switching a question off. */
export const UNASKED_MEANS: Record<AskReason, string> = {
    untrusted: "Something that it reads could make it do this without you noticing.",
    sensitive:
        "It can send any private data that it reads without you noticing. New code for it waits for you instead.",
    always: "It can do this at any time without you noticing. New code for it waits for you instead.",
    confirm: "It does this without asking you.",
};

/** Whether new code for a unit waits for the user while this question is off. The daemon decides it. */
export function makesCodeWait(reason: AskReason): boolean {
    return reason === "sensitive" || reason === "always";
}

/** For each reason that wyco has to ask about a unit, which of its calls that is about. */
export function askRules(
    access: readonly UnitAccess[],
    unasked: readonly AskReason[],
): Array<{ reason: AskReason; ids: string[]; isAsked: boolean }> {
    const order = Object.keys(ASK_TITLE) as AskReason[];
    return order
        .map((reason) => ({
            reason,
            ids: access.filter(({ reasons }) => reasons.includes(reason)).map(({ id }) => id),
            isAsked: !unasked.includes(reason),
        }))
        .filter(({ ids }) => ids.length > 0);
}

/** The access of a unit as it would be if the user were not asked about these. */
export function withUnasked(
    access: readonly UnitAccess[],
    manifest: UnitManifest,
    unasked: readonly AskReason[],
): UnitAccess[] {
    return access.map((use) => {
        const asked = use.reasons.filter((reason) => !unasked.includes(reason));
        return { ...use, asks: confirmationMode(asked, manifest.uses[use.id]?.confirm) };
    });
}

export type GrantChange = "new" | "changed" | "same";
type ShownGrant = Grant & { id: string };

export interface GrantDiff {
    grant: ShownGrant;
    change: GrantChange;
    previousTier?: string;
    /** Set when its calls will ask something else, which can be because of other access. */
    previousAsks?: ConfirmationMode;
    /** The user turned it off. Something that was off before is the same. */
    isOff?: boolean;
}

/** What the user is told about a capability. A field that its source added is not a change to it. */
function meaningOf(access: readonly UnitAccess[] | null, id: string): string | undefined {
    const use = access?.find((other) => other.id === id);
    return use && JSON.stringify({ ...use, output_schema: undefined, reasons: undefined });
}

/** What a grant allows, as text. That the app can do without it changes nothing about that. */
function whatItAllows({ optional: _, ...grant }: ShownGrant): string {
    return JSON.stringify(grant);
}

const NOTHING_OFF: Record<"before" | "after", readonly TurnedOffPart[]> = { before: [], after: [] };

/**
 * Compares grants with the approved manifest. On a first install nothing is marked as new. What the user turned
 * off is in neither manifest, and comes last.
 */
export function diffGrants(
    approved: UnitManifest | null,
    next: UnitManifest,
    access: { before: readonly UnitAccess[] | null; after: readonly UnitAccess[] } = { before: null, after: [] },
    turnedOff = NOTHING_OFF,
): { grants: GrantDiff[]; removed: ShownGrant[] } {
    const grantsOf = (manifest: UnitManifest | null): ShownGrant[] =>
        Object.entries(manifest?.uses ?? {}).map(([id, grant]) => ({ id, ...grant }));
    const before = new Map(grantsOf(approved).map((g) => [g.id, g]));
    const wasOff = new Set(turnedOff.before.map((part) => part.access.id));
    const off = turnedOff.after.map(({ grant, access: { id } }): GrantDiff => {
        return { grant: { id, ...grant }, change: !approved || wasOff.has(id) ? "same" : "changed", isOff: true };
    });
    const isOff = new Set(off.map(({ grant }) => grant.id));

    return {
        grants: grantsOf(next).map((grant): GrantDiff => {
            const prev = before.get(grant.id);
            if (!approved) {
                return { grant, change: "same" };
            }
            if (!prev) {
                return { grant, change: "new" };
            }

            const isSameMeaning = meaningOf(access.before, grant.id) === meaningOf(access.after, grant.id);
            if (isSameMeaning && whatItAllows(prev) === whatItAllows(grant)) {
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
        }).concat(off),
        removed: [...before.values()].filter(({ id }) => !(id in next.uses) && !isOff.has(id)),
    };
}

/** What a review asks about a unit: all that a new one uses, and otherwise what is different. */
function askedAbout({ approved_manifest: approved, approved_access, manifest, access, ...unit }: UnitSummary): GrantDiff[] {
    const { grants } = diffGrants(
        approved,
        manifest,
        { before: approved_access, after: access },
        { before: unit.approved_turned_off, after: unit.turned_off },
    );
    return approved ? grants.filter(({ change }) => change !== "same") : grants;
}

/**
 * For each unit of a review, by ID, what it uses that says the same as a line further up. `shown` has the units
 * in the order in which the user reads about them.
 */
export function coveredAbove(shown: readonly UnitSummary[]): Map<string, ReadonlySet<string>> {
    const said = new Set<string>();
    return new Map(
        shown.map((unit) => {
            const { manifest, access } = unit;
            const lines = askedAbout(unit)
                .filter(({ isOff }) => !isOff)
                .map(({ grant }) => {
                    const use = access.find(({ id }) => id === grant.id);
                    const isCallersChoice = runsPerCall(manifest) && use?.asks === "none";
                    return { id: grant.id, says: [whatItAllows(grant), meaningOf(access, grant.id), isCallersChoice].join("\n") };
                });
            const covered = lines.filter(({ says }) => said.has(says)).map(({ id }) => id);
            lines.forEach(({ says }) => said.add(says));
            return [unit.id, new Set(covered)];
        }),
    );
}

/** What the user may not want when they decline a review: each line that it asks about, and that is on. */
export function linesOf(shown: readonly UnitSummary[]): Array<{ unitId: string; id: string }> {
    const covered = coveredAbove(shown);
    return shown.flatMap((unit) =>
        askedAbout(unit)
            .filter(({ grant, isOff }) => !isOff && !covered.get(unit.id)?.has(grant.id))
            .map(({ grant }) => ({ unitId: unit.id, id: grant.id })),
    );
}

/** What is off in a unit once the user turns one more part off, or on again. */
export function turnedOffWith(parts: readonly TurnedOffPart[], id: string, isOn: boolean): string[] {
    const others = parts.map(({ access }) => access.id).filter((other) => other !== id);
    return isOn ? others : [...others, id];
}

/** Why a unit in the list doesn't work. Null if it does, or if the user can still decide on it. */
export function whyClosed(unit: UnitSummary): string | null {
    const name = unitTitle(unit.id);
    if (unit.decided_with.length > 0) {
        return null;
    }
    if (unit.paused_by.length > 0) {
        return `${name} is paused, because something it uses changed: ${unit.paused_by.join("; ")}. Its agent can send you a version that fits.`;
    }
    if (unit.last_update_declined) {
        return `You declined ${name}. Its agent can send you a new version.`;
    }
    if (unit.approved_manifest) {
        return null;
    }
    return `${name} is only a draft. Its agent still works on it, or hasn't submitted it to you.`;
}

/** Whether an agent works on a unit that the user never had, and has nothing to ask yet. */
export function isOnlyDraft(unit: UnitSummary): boolean {
    return !unit.approved_manifest && unit.decided_with.length === 0 && !unit.last_update_declined;
}

/** What wyco kept a program from doing, for the user to decide about. */
export function blockedLine(
    { blocked }: UnitSummary,
    catalogue: ReadonlyMap<string, CapabilityDescriptor>,
): string {
    const [first = "", ...others] = blocked;
    const more = others.length > 0 ? ` and ${others.length} more` : "";
    return `wyco blocked ${nameOfCall(first, catalogue)}${more}, because it can't ask you about an app in the background. Open it to decide.`;
}

/** What keeps a unit from doing its work, if anything. Says who, but not what: it may show on a lock screen. */
export function stopOf({ id, paused_by: changes, blocked }: UnitSummary): Array<{ id: string; text: string }> {
    if (changes.length > 0) {
        return [{ id: `${id}:${changes.join()}`, text: `${unitTitle(id)} is paused` }];
    }
    return blocked.length > 0 ? [{ id: `${id}:${blocked.join()}`, text: `wyco blocked ${unitTitle(id)}` }] : [];
}

/** The devices to show: those that an approved app can change, and those with something for the user to undo. */
export function shownDevices(devices: readonly DeviceStatus[], units: Iterable<UnitSummary>): DeviceStatus[] {
    const access = [...units].flatMap((unit) => unit.approved_access ?? []);
    return devices.filter(
        (device) => device.locked || device.priorities.length > 0 || canChange(access, device),
    );
}

/** Whether a unit changes this device, by itself or with a program that it may start. */
const canChange = (access: readonly UnitAccess[], { source }: DeviceStatus) =>
    access.some(
        ({ id, asks_when: asksWhen, changes = [] }) =>
            asksWhen !== undefined && [id, ...changes].some((changed) => changed.startsWith(`${source}.`)),
    );

/**
 * Whether a program that has no view starts as soon as the user allows it, unless they choose otherwise.
 * If another unit in the review can start it, that one does. And a device such as the light only changes
 * once somebody asks for it, or allowing two modes would start both.
 */
export function startsOnceAllowed(
    { id, access }: UnitSummary,
    review: readonly UnitSummary[],
    devices: readonly DeviceStatus[],
): boolean {
    return startersOf(id, review).length === 0 && !devices.some((device) => canChange(access, device));
}

/** The units that run another one when they need it, and don't only read it. */
export function startersOf(unitId: string, units: readonly UnitSummary[]): UnitSummary[] {
    return units.filter(({ access }) => access.some(({ id, start }) => id === unitId && start !== false));
}

export interface DeviceQuestion extends DeviceRequest {
    device: DeviceStatus;
}

/** The apps that wait for the user to say whether they get a device, the first one first. */
export function deviceQuestions(devices: readonly DeviceStatus[]): DeviceQuestion[] {
    return devices
        .flatMap((device) => device.asking.map((request) => ({ ...request, device })))
        .sort((a, b) => a.since - b.since);
}

/** "42 minutes" or "2 hours 5 minutes", and never less than a minute. */
export function duration(ms: number): string {
    const total = Math.max(1, Math.ceil(ms / 60_000));
    const count = (n: number, unit: string) => (n > 0 ? [`${n} ${unit}${n === 1 ? "" : "s"}`] : []);
    return [...count(Math.floor(total / 60), "hour"), ...count(total % 60, "minute")].join(" ");
}

export function capitalized(text: string): string {
    return text.charAt(0).toUpperCase() + text.slice(1);
}

const CHOICE_TITLE: Record<AgentChoice, string> = {
    allow: "Go ahead",
    one_hour: "Go ahead for 1 hour",
    ask: "Ask me",
    block: "Block",
};

/** What the user can choose for an action of agents. What counts now until some time says how long that is. */
export function choiceTitle(choice: AgentChoice, until: number | null = null, now = Date.now()): string {
    return choice === "one_hour" && until !== null ? `Go ahead, ${duration(until - now)} left` : CHOICE_TITLE[choice];
}

const nameOfPlace = (unitId: string | null) => (unitId === null ? "An agent" : unitTitle(unitId));
const timeLeft = (until: number | null, now: number) => (until === null ? "" : `, ${duration(until - now)} left`);

/** Who may change a device now, and who goes on after that. */
export function deviceLine({ name, stack, locked }: DeviceStatus, now = Date.now()): string {
    const device = capitalized(reveal(name));
    if (locked) {
        return `${device} is locked${timeLeft(locked.until, now)}`;
    }
    const [top, next, ...others] = stack.map((place) => nameOfPlace(place.unit_id));
    if (top === undefined) {
        return `No app is using ${reveal(name)}`;
    }
    const after = [...(next ? [`then ${next}`] : []), ...(others.length > 0 ? [`and ${others.length} more`] : [])];
    return `${device}: ${top}${after.length > 0 ? `, ${after.join(" ")}` : ""}`;
}

/** Null while a device responds. */
export function deviceProblem({ name, problem }: DeviceStatus): string | null {
    return problem && `${capitalized(reveal(name))} isn't responding: ${reveal(problem)}`;
}

/** For the title of an app: whether it has a device, or why not. Null if it doesn't use it at the moment. */
export function deviceLabel(status: DeviceStatus, unitId: string): string | null {
    const { name, stack, asking, locked, refused, problem } = status;
    const device = reveal(name);
    const isRefused = refused.includes(unitId);
    if (locked) {
        return isRefused ? `${capitalized(device.replace(/^the /i, ""))} locked` : null;
    }
    if (asking.some((request) => request.unit_id === unitId)) {
        return `Asks for ${device}`;
    }
    const turn = stack.findIndex((place) => place.unit_id === unitId);
    if (turn === 0 && problem) {
        return `No answer from ${device}`;
    }
    if (turn >= 0) {
        return `${turn === 0 ? "Has" : "Waiting for"} ${device}`;
    }
    return isRefused ? `Without ${device}` : null;
}

/** Each app that uses a device, and when it is its turn. */
export function deviceStack({ stack }: DeviceStatus, now = Date.now()) {
    const turn = (i: number) => ["Has it now", "Next"][i] ?? "After that";
    return stack.map(({ id, unit_id: unitId, until }, i) => ({
        id,
        name: nameOfPlace(unitId),
        turn: `${turn(i)}${timeLeft(until, now)}`,
    }));
}

/** What the user is asked if an app wants a device that another one has. */
export function deviceQuestion({ unit_id: unitId, device }: DeviceQuestion): { title: string; text: string } {
    const name = reveal(device.name);
    const app = unitTitle(unitId);
    const title = `Let ${app} use ${name}?`;
    const later = `If you say “Not now”, ${app} has its turn once nobody else needs ${name}.`;
    const holder = device.stack[0]?.unit_id ?? null;
    if (holder === null) {
        return { title, text: `An agent changed ${name}, and it stays like that until you allow this. ${later}` };
    }
    const who = holder === unitId ? `${app}, open in another window,` : unitTitle(holder);
    return { title, text: `${who} is using ${name} right now, and goes on afterwards. ${later}` };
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

/** What a capability does, short enough for a list. */
export function nameOfCall(id: string, catalogue: ReadonlyMap<string, CapabilityDescriptor>): string {
    const description = catalogue.get(id)?.description;
    return description ? quoted(description, 80) : id;
}

/** What became of a request that the user is still reading. */
export function sinceRead(
    read: readonly UnitSummary[],
    latest: readonly UnitSummary[] | undefined,
): "same" | "changed" | "gone" {
    if (!latest) {
        return "gone";
    }
    return mainOf(latest).approval_digest === mainOf(read).approval_digest ? "same" : "changed";
}

/** What became of an update, in one line. */
export function revisionOutcome({ status, decision }: RevisionSummary): string {
    const byUser = decision?.by === "user";
    const allowed = byUser ? "You allowed it." : "It needed no more access, so you weren't asked.";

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
        case "outdated":
            return "What it uses has changed since, so it no longer waits for you. It never ran.";
    }
}

/** What gave a unit its access to something: an update, or the user when they turned it on. */
export function accessOrigin({ granted_by: update, turned_on_at: turnedOnAt }: AccessOrigin): string | null {
    const dayOf = (time: number) => new Date(time).toLocaleDateString([], { month: "short", day: "numeric" });
    if (turnedOnAt !== undefined) {
        return `You turned this on, on ${dayOf(turnedOnAt)}`;
    }
    if (!update) {
        return null;
    }
    if (update.decision?.by !== "user") {
        return `Part of it since update ${update.number}`;
    }

    return `You allowed this in update ${update.number}, on ${dayOf(update.decision.at)}`;
}

function nameActor(
    { actor, actor_id }: Pick<DecisionRecord, "actor" | "actor_id">,
    nameOf: (unitId: string) => string,
): string {
    switch (actor) {
        case "user":
            return "You";
        case "policy":
            return "wyco";
        case "unit":
            return nameOf(actor_id);
        case "agent":
            return `Agent (${reveal(actor_id)})`;
    }
}

/** Which version of a unit a record is about, and which one gave it the access it used. */
function traceLine({ revision_id, revision_number, access_from: from }: RevisionTrace): string {
    if (!from || from.revision_id === revision_id) {
        return `Update ${revision_number}`;
    }
    return `Update ${revision_number}, access from update ${from.revision_number}`;
}

/** What the user said when one unit wanted a device that another one had. */
function handoverLine({ unit_id: unitId, over, handover }: DevicePriority & { handover: Handover }): string {
    const name = unitTitle(unitId);
    if (handover === "no") {
        return `Not for ${name}`;
    }
    if (handover === "always" && over) {
        return `${name} may always interrupt ${unitTitle(over)}`;
    }
    return `For ${name}, ${handover === "one_hour" ? "for 1 hour" : "until it's done"}`;
}

/** Who made a decision, and below it who had asked and which unit it is about. */
export function whoDecided(
    record: DecisionRecord,
    /** Another unit may have the ID by now, so this also gets which one it was, if that is known. */
    nameOfInstalled: (unitId: string, installationId: string | undefined) => string,
): { who: string; lines: string[] } {
    const { actor, outcome, requested_by: requester, trace, details } = record;
    const nameOf = (unitId: string) => nameOfInstalled(unitId, trace?.installation_id);
    const lines: string[] = [];

    if (outcome === "granted" && (actor === "policy" || details?.asked === false)) {
        lines.push("You weren't asked");
    }
    if (requester) {
        lines.push(`Requested by ${requester.actor === "user" ? "you" : nameActor(requester, nameOf)}`);
    }
    // One of them had another name until 2027
    const saved = (details?.unasked ?? null) as Array<AskReason | "destructive"> | null;
    const unasked = saved && saved.map((reason) => (reason === "destructive" ? "always" : reason));
    if (unasked && actor === "unit") {
        lines.push("You switched its question off");
    } else if (unasked && actor === "agent") {
        lines.push("You let agents do this without asking");
    } else if (unasked) {
        lines.push(...unasked.map((reason) => `No longer asks about: ${ASK_TITLE[reason]}`));

        if (unasked.length === 0) {
            lines.push("Asks about everything again");
        }
    }
    const turnedOff = details?.turned_off;
    if (Array.isArray(turnedOff)) {
        lines.push(turnedOff.length > 0 ? `Without ${turnedOff.join(", ")}` : "With everything that it can use");
    }
    if (Array.isArray(details?.unwanted)) {
        lines.push(`You didn't want ${details.unwanted.join(", ")}`);
    }
    if (details?.choice) {
        lines.push(`You chose: ${choiceTitle(details.choice as AgentChoice)}`);
    }
    if (details?.handover) {
        lines.push(handoverLine(details as unknown as DevicePriority & { handover: Handover }));
    }
    if (Array.isArray(details?.dropped)) {
        const dropped = (details.dropped as Array<string | null>).map(nameOfPlace).join(", ");
        lines.push(details.unit_id ? `Back to ${unitTitle(String(details.unit_id))}, without ${dropped}` : `Without ${dropped}`);
    }
    if (trace) {
        const isNamed = actor === "unit" || requester?.actor === "unit";
        const update = traceLine(trace);
        lines.push(isNamed ? update : `${nameOf(trace.unit_id)}: ${update}`);
    }
    return { who: nameActor(record, nameOf), lines };
}

/** What an update changed, one line each. */
export function changeLines(revision: RevisionSummary, labelOf: (capabilityId: string) => string): string[] {
    const { changes, is_damaged: isDamaged, view_check: viewCheck } = revision;
    const lines: string[] = [];

    if (isDamaged) {
        lines.push("Its saved files are damaged, so wyco won't run it.");
    }
    if (changes) {
        lines.push(...changes.reasons);
        lines.push(...changes.removed.map((id) => `No longer uses: ${labelOf(id)}`));

        if (changes.code) {
            lines.push("New code");
        }
    }
    if (viewCheck === "not_checked") {
        lines.push("wyco couldn't test its view");
    }
    return lines;
}
