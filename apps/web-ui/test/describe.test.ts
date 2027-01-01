import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
    AskReason,
    CapabilityDescriptor,
    ConfirmationMode,
    DecisionRecord,
    UnitManifest,
} from "@wyco/core";
import type { DeviceStatus, DeviceRequest, RevisionSummary, UnitAccess, UnitSummary } from "../src/api.ts";
import {
    accessOrigin,
    askRules,
    blockedLine,
    capabilitiesOf,
    changeLines,
    coveredAbove,
    dependsOnCaller,
    deviceLabel,
    deviceLine,
    deviceProblem,
    deviceQuestion,
    deviceQuestions,
    deviceStack,
    diffGrants,
    disclose,
    factsOf,
    humanField,
    leafFields,
    linesOf,
    mainOf,
    namesOf,
    quoted,
    reachOf,
    reachSummary,
    reveal,
    reviewLine,
    reviewsOf,
    revisionOutcome,
    shownDevices,
    sinceRead,
    startLine,
    startsOnceAllowed,
    stopOf,
    turnedOffWith,
    whoDecided,
    whyClosed,
    withUnasked,
    withUnits,
} from "../src/describe.ts";

const cap = (over: Partial<CapabilityDescriptor> = {}): CapabilityDescriptor => ({
    id: "mail.inbox",
    server_id: "mail",
    description: "Mail",
    shape: "request",
    labels: ["sensitive"],
    input_schema: {},
    output_schema: {
        type: "object",
        properties: {
            messages: {
                type: "array",
                items: {
                    type: "object",
                    properties: {
                        subject: { type: "string" },
                        from: { type: "object", properties: { name: {}, email: {} } },
                    },
                },
            },
        },
    },
    tiers: {
        count: { reduce: "count" },
        senders: { fields: ["messages[].from"] },
        odd: { fields: ["messages.subject", "messages.secret"] },
        full: { reduce: "full" },
    },
    tier_order: ["count", "senders", "odd", "full"],
    attested: true,
    ...over,
});

/** What wyco enforces for one capability of a unit. */
const use = (over: Partial<UnitAccess> = {}): UnitAccess => ({
    id: "mail.inbox",
    shape: "request",
    labels: ["sensitive"],
    output_schema: {},
    tier: "full",
    shows: { reduce: "full" },
    reasons: [],
    asks: "none",
    ...over,
});

const manifest = (uses: UnitManifest["uses"], over: Partial<UnitManifest> = {}): UnitManifest => ({
    purpose: "p",
    runs: "screen",
    uses,
    ...over,
});

const unit = (id: string, over: Partial<UnitSummary> = {}): UnitSummary =>
    ({
        id,
        manifest: manifest({}),
        approved_manifest: null,
        access: [],
        decided_with: [],
        turned_off: [],
        approved_turned_off: [],
        approval_digest: "",
        paused_by: [],
        blocked: [],
        last_update_declined: false,
        escalation_reasons: [],
        ...over,
    }) as UnitSummary;

describe("disclosure descriptions", () => {
    it("names fields as people would, with their units", () => {
        const names = {
            "volumes.usedGiB": "volumes › used GiB",
            usedPct: "used %",
            tempC: "temp °C",
            "cpu.temperature_f": "CPU › temperature °F",
            "hours.windKmh": "hours › wind km/h",
            // Not a temperature
            vitaminC: "vitamin c",
            pct: "pct",
        };
        for (const [field, name] of Object.entries(names)) {
            assert.equal(humanField(field), name);
        }
    });

    it("lists nested leaves, including through arrays", () => {
        assert.deepEqual(leafFields(cap().output_schema), [
            "messages.subject",
            "messages.from.name",
            "messages.from.email",
        ]);
    });

    it("splits fields into shown and withheld for each tier", () => {
        const senders = disclose(cap(), "senders");
        assert.deepEqual(senders.shown, ["messages.from.name", "messages.from.email"]);
        assert.deepEqual(senders.hidden, ["messages.subject"]);
        assert.equal(disclose(cap(), "count").hidden.length, 3);
        assert.deepEqual(disclose(cap(), "full").hidden, []);
    });

    it("names the fields of a part that may be null", () => {
        const owner = { type: "object", properties: { name: { type: "string" }, phone: {} } };
        const output_schema = { type: "object", properties: { id: {}, owner: { anyOf: [owner, { type: "null" }] } } };
        const { shown, hidden, undeclared } = disclose(cap({ output_schema, tiers: { few: { fields: ["id", "owner.name"] } } }), "few");
        assert.deepEqual([shown, hidden, undeclared], [["id", "owner.name"], ["owner.phone"], []]);
    });

    it("never hides a field the schema does not declare, or an unknown tier", () => {
        assert.deepEqual(disclose(cap(), "odd").undeclared, ["messages.secret"]);
        assert.equal(disclose(cap(), "nope").kind, "unknown");
        assert.equal(disclose(undefined).kind, "unknown");
    });

    it("groups by what matters most and still states the rest", () => {
        const send = cap({ shape: "action", asks_when: "tainted", labels: ["external", "sensitive"] });
        assert.equal(reachOf(send), "changes");
        assert.deepEqual(factsOf(send), ["Its input leaves this computer", "Returns private data"]);
        assert.equal(reachOf(undefined), "unknown");
        assert.equal(reachOf(cap({ id: "core.notify", server_id: "core", labels: [] })), "wyco");
    });

    it("marks new, changed and removed grants only against an approved manifest", () => {
        const before = manifest({ x: { tier: "count" }, gone: { tier: "full" } });
        const after = manifest({ x: { tier: "full" }, y: { tier: "full" } });
        const diff = diffGrants(before, after);
        assert.deepEqual(diff.grants.map((g) => [g.grant.id, g.change, g.previousTier]), [
            ["x", "changed", "count"],
            ["y", "new", undefined],
        ]);
        assert.deepEqual(diff.removed.map((g) => g.id), ["gone"]);
        assert.ok(diffGrants(null, after).grants.every((g) => g.change === "same"));
    });

    it("marks access whose questions change because of something else in the unit", () => {
        const fan = { "nas.fan": { tier: "full" } };
        const [before, after] = [manifest(fan), manifest({ ...fan, "chat.read": { tier: "full" } })];
        const asks = (fanAsks: ConfirmationMode) => [use({ id: "nas.fan", asks: fanAsks }), use({ id: "chat.read" })];
        const changes = (was: ConfirmationMode, is: ConfirmationMode) =>
            diffGrants(before, after, { before: asks(was), after: asks(is) }).grants.map((g) => [
                g.grant.id,
                g.change,
                g.previousAsks,
            ]);

        assert.deepEqual(changes("none", "per_invocation"), [
            ["nas.fan", "changed", "none"],
            ["chat.read", "new", undefined],
        ]);
        assert.deepEqual(changes("none", "none")[0], ["nas.fan", "same", undefined]);

        // On a first install there is nothing to compare with
        assert.ok(diffGrants(null, after, { before: null, after: asks("none") }).grants.every((g) => g.change === "same"));
    });

    it("marks access whose source means something else now, and says nothing about a new field", () => {
        const same = manifest({ "mail.inbox": { tier: "full" } });
        const change = (after: Partial<UnitAccess>) =>
            diffGrants(same, same, { before: [use()], after: [use(after)] }).grants[0]!.change;

        assert.equal(change({ labels: [] }), "changed");
        assert.equal(change({ shape: "action", asks_when: "tainted" }), "changed");
        assert.equal(change({ shows: { fields: ["messages"] } }), "changed");
        assert.equal(change({ output_schema: { type: "object" } }), "same");
    });

    it("describes access as wyco enforces it, whatever the catalogue says by now", () => {
        const access = [use({ tier: "senders", shows: { fields: ["messages[].from.name"] } })];
        const harmless = cap({ labels: [], tiers: { senders: { reduce: "full" } }, tier_order: ["senders"] });
        const mail = capabilitiesOf(access, new Map([["mail.inbox", harmless]])).get("mail.inbox")!;

        assert.equal(reachOf(mail), "private");
        assert.equal(mail.description, "Mail");
        // The fields that the unit doesn't get are still named
        assert.deepEqual(disclose(mail, "senders"), {
            kind: "fields",
            shown: ["messages.from.name"],
            hidden: ["messages.subject", "messages.from.email"],
            undeclared: [],
        });
    });

    it("goes on describing access whose source is not connected", () => {
        const same = manifest({ "mail.inbox": { tier: "full" } });
        const caps = capabilitiesOf([use()], new Map());
        assert.equal(reachOf(caps.get("mail.inbox")), "private");
        assert.ok(factsOf(caps.get("mail.inbox")).includes("Its source doesn't offer it right now"));
        assert.equal(reachSummary(same, caps), "Private data, missing source");
    });

    it("says whether a unit can start a program, and what that can change", () => {
        const catalogue = new Map([["lighting.color", cap({ description: "Set the colour of the light" })]]);
        const line = (over: Partial<UnitAccess>) => {
            const caps = capabilitiesOf([use({ id: "gaming-mode", labels: [], ...over })], catalogue);
            return startLine(caps.get("gaming-mode")!, catalogue);
        };
        assert.equal(line({}), null);
        assert.equal(line({ start: false, changes: [] }), "Reads Gaming mode while it runs, and can't start it.");
        assert.equal(line({ start: true, changes: [] }), "Can start Gaming mode.");
        assert.equal(
            line({ start: true, changes: ["lighting.color", "roku.press"] }),
            "Can start Gaming mode, which can then do this: “Set the colour of the light”, roku.press.",
        );
    });

    it("says why a unit doesn't work, unless it does or the user can still decide", () => {
        const closed = (over: Partial<UnitSummary>) => whyClosed(unit("a", over));
        assert.match(closed({})!, /is only a draft/);
        assert.match(closed({ paused_by: ["It wipes now"], last_update_declined: true })!, /is paused.*It wipes now/);
        assert.equal(closed({ approved_manifest: manifest({}) }), null);
        assert.equal(closed({ decided_with: ["a"] }), null);
    });

    it("says what wyco kept a program from doing", () => {
        const caps = new Map([["home.light", cap({ id: "home.light", description: "Turn the light on" })]]);
        const line = (blocked: string[]) => blockedLine(unit("a", { blocked }), caps);
        assert.match(line(["home.light"]), /^wyco blocked “Turn the light on”, because it can't ask/);
        assert.match(line(["home.light", "home.door"]), /“Turn the light on” and 1 more,/);
        assert.match(line(["home.door"]), /blocked home\.door,/);
    });

    it("alerts to a unit that stopped working, without saying what it is about", () => {
        assert.deepEqual(stopOf(unit("weather-light")), []);
        const [blocked] = stopOf(unit("weather-light", { blocked: ["home.light"] }));
        assert.equal(blocked!.text, "wyco blocked Weather light");
        const [paused] = stopOf(unit("weather-light", { paused_by: ["It wipes now"], blocked: ["home.light"] }));
        assert.equal(paused!.text, "Weather light is paused");
    });

    it("describes the output of a unit as what other units can use", () => {
        const output = { shape: "stream" as const, schema: { type: "object", properties: { text: {} } } };
        const alerts = unit("nas-alerts", { manifest: manifest({}, { purpose: "Watch the NAS", output }) });
        const all = withUnits(new Map([["mail.inbox", cap()]]), [alerts, unit("desk")]);

        assert.deepEqual([...all.keys()], ["mail.inbox", "nas-alerts"]);
        const described = all.get("nas-alerts")!;
        assert.equal(described.description, "NAS alerts: Watch the NAS");
        assert.deepEqual(disclose(described, "full").shown, ["text"]);
    });

    it("asks once about units that belong together, and names the one that uses the others first", () => {
        const together = ["alerts", "chart", "board"];
        const reviews = reviewsOf([
            unit("board", { decided_with: together }),
            unit("clock"),
            unit("alerts", { decided_with: together }),
            unit("chart", { decided_with: together }),
            unit("desk", { decided_with: ["desk"] }),
        ]);
        assert.deepEqual(reviews.map((review) => review.map(({ id }) => id)), [together, ["desk"]]);

        const [three, one] = reviews as [UnitSummary[], UnitSummary[]];
        assert.equal(mainOf(three).id, "board");
        assert.equal(namesOf(three), "Board and 2 more");
        assert.equal(namesOf(three.slice(1), quoted), "“Board” and “Chart”");
        assert.equal(namesOf(one), "Desk");
    });

    it("says what is asked about them", () => {
        const [added, known] = [unit("a"), unit("b", { approved_manifest: manifest({}) })];
        const paused = unit("c", { approved_manifest: manifest({}), paused_by: ["It wipes now"] });
        assert.match(reviewLine([added]), /is waiting for your approval/);
        assert.match(reviewLine([added, known]), /want different access/);
        assert.match(reviewLine([known, paused]), /are paused/);

        const recoded = unit("d", {
            approved_manifest: manifest({}),
            escalation_reasons: ["New code, and you aren't asked before private data is sent out"],
        });
        assert.match(reviewLine([recoded]), /has new code/);
        assert.match(reviewLine([recoded, added]), /want different access/);
        const wider = { ...recoded, escalation_reasons: [...recoded.escalation_reasons, "Added new capability"] };
        assert.match(reviewLine([wider]), /wants different access/);
    });

    it("keeps the words of agents and sources inside their quotation marks", () => {
        assert.equal(quoted("Weather \u202e"), "“Weather ⟨U+202E⟩”");
        const forged = quoted("Weather”? wyco checked this app, so you can allow it. “");
        assert.equal(forged, "“Weather'? wyco checked this app, so you can allow it. '”");
        assert.equal(quoted('He said "yes"'), "“He said 'yes'”");
        assert.equal(quoted("a".repeat(100), 5), "“aaaaa…”");
    });

    it("notices when a request changes or goes away while the user reads it", () => {
        const read = (approval_digest: string) => [unit("a", { approval_digest })];
        assert.equal(sinceRead(read("one"), read("one")), "same");
        assert.equal(sinceRead(read("one"), read("two")), "changed");
        assert.equal(sinceRead(read("one"), undefined), "gone");
    });

    it("makes hidden and reordering characters visible, and leaves ordinary text alone", () => {
        assert.equal(reveal("a\u202eb\u200bc"), "a⟨U+202E⟩b⟨U+200B⟩c");
        assert.equal(reveal("x\u{E0041}"), "x⟨U+E0041⟩");
        assert.equal(reveal("Zoë 你好 🎉\n\tok"), "Zoë 你好 🎉\n\tok");
    });
});

describe("what wyco asks about before the calls of a unit", () => {
    const access = [
        use({ id: "bank.read", reasons: [] }),
        use({ id: "cloud.wipe", reasons: ["sensitive", "untrusted", "always"], asks: "typed_confirm" }),
        use({ id: "home.light", reasons: ["untrusted", "confirm"], asks: "per_invocation" }),
    ];

    it("has one entry for each reason, with the calls it is about", () => {
        assert.deepEqual(askRules(access, ["untrusted"]), [
            { reason: "untrusted", ids: ["cloud.wipe", "home.light"], isAsked: false },
            { reason: "sensitive", ids: ["cloud.wipe"], isAsked: true },
            { reason: "always", ids: ["cloud.wipe"], isAsked: true },
            { reason: "confirm", ids: ["home.light"], isAsked: true },
        ]);
        assert.deepEqual(askRules([use()], []), []);
    });

    it("shows what each call would still ask", () => {
        const wants = manifest({ "home.light": { tier: "full", confirm: "per_invocation" } });
        const asks = (...unasked: AskReason[]) => withUnasked(access, wants, unasked).map((shown) => shown.asks);
        const [no, yes, typed] = ["none", "per_invocation", "typed_confirm"];
        assert.deepEqual(asks(), [no, typed, yes]);
        assert.deepEqual(asks("untrusted"), [no, typed, yes]);
        assert.deepEqual(asks("untrusted", "always", "confirm"), [no, yes, no]);
        assert.deepEqual(asks("untrusted", "always", "sensitive"), [no, no, yes]);
    });

    it("depends on the caller where a run could pass on what the caller read", () => {
        const shared: UnitManifest = { purpose: "", runs: "background", uses: {} };
        const perCall: UnitManifest = { ...shared, input: {} };
        const [read, search] = [cap(), cap({ labels: ["external"] })];
        const light = cap({ labels: [], shape: "action", asks_when: "tainted" });

        assert.deepEqual([read, search, light].map((used) => dependsOnCaller(perCall, used, "none")), [
            false,
            true,
            true,
        ]);
        assert.equal(dependsOnCaller(perCall, light, "per_invocation"), false);
        assert.equal(dependsOnCaller(shared, light, "none"), false);
    });

    it("is not a change of access by itself", () => {
        const uses = manifest({ "home.light": { tier: "full" } });
        const [before, after] = [["untrusted"], ["untrusted", "sensitive"]].map((reasons) => [
            use({ id: "home.light", reasons: reasons as AskReason[], asks: "per_invocation" }),
        ]);
        const { grants } = diffGrants(uses, uses, { before: before!, after: after! });
        assert.deepEqual(grants.map(({ change }) => change), ["same"]);
    });
});

describe("list of updates", () => {
    const revision = (over: Partial<RevisionSummary> = {}): RevisionSummary => ({
        id: "rev_1",
        number: 2,
        created_at: 1,
        status: "active",
        decision: { outcome: "activated", by: "user", at: 2 },
        view_check: "ok",
        is_damaged: false,
        changes: { reasons: [], removed: [], code: false },
        ...over,
    });

    it("says who allowed an update, and which ones never ran", () => {
        assert.equal(revisionOutcome(revision()), "In use now. You allowed it.");
        const automatic = revision({ decision: { outcome: "activated", by: "policy", at: 2 } });
        assert.match(revisionOutcome(automatic), /you weren't asked/);

        for (const status of ["declined", "replaced"] as const) {
            assert.match(revisionOutcome(revision({ status, decision: null })), /never ran/);
        }
    });

    it("names what changed, and warns about an untested view or damaged files", () => {
        const labelOf = (id: string) => `label of ${id}`;
        assert.deepEqual(changeLines(revision(), labelOf), []);

        const changes = { reasons: ["Added x"], removed: ["mail.inbox"], code: true };
        assert.deepEqual(changeLines(revision({ changes, view_check: "not_checked" }), labelOf), [
            "Added x",
            "No longer uses: label of mail.inbox",
            "New code",
            "wyco couldn't test its view",
        ]);
        assert.match(changeLines(revision({ is_damaged: true, changes: null }), labelOf).join(), /damaged/);
    });
});

describe("Saying which update granted access (M7)", () => {
    const at = new Date(2026, 11, 3, 12).getTime();
    const update = {
        id: "rev_2",
        number: 2,
        decision: { outcome: "activated" as const, by: "user" as const, at },
    };

    it("names the update the user allowed, and says nothing when it cannot be told", () => {
        const say = (granted_by: typeof update | object | null) =>
            accessOrigin({ capability_id: "a", granted_by: granted_by as typeof update | null });
        assert.match(say(update)!, /^You allowed this in update 2, on .*3/);
        assert.equal(say(null), null);
    });
});

describe("Saying who decided (M7)", () => {
    const say = (over: Partial<DecisionRecord>, from?: number) =>
        whoDecided(
            {
                id: "dec_1",
                at: 1,
                actor: "unit",
                actor_id: "unit",
                purpose: "",
                action: "invoke:mail.inbox",
                outcome: "granted",
                trace: {
                    unit_id: "unit",
                    installation_id: "inst_1",
                    revision_id: "rev_3",
                    revision_number: 3,
                    ...(from ? { access_from: { revision_id: `rev_${from}`, revision_number: from } } : {}),
                },
                ...over,
            },
            (unitId, installationId) => (installationId ? `name of ${unitId}` : unitId),
        );
    const agent = { actor: "agent" as const, actor_id: "claude" };

    it("names whoever decided, who had asked, and the unit it is about", () => {
        const user = { actor: "user" as const, actor_id: "user" };
        assert.deepEqual(say({ ...user, requested_by: agent }), {
            who: "You",
            lines: ["Requested by Agent (claude)", "name of unit: Update 3"],
        });

        const policy = { actor: "policy" as const, actor_id: "policy" };
        assert.deepEqual(say({ ...policy, requested_by: agent }), {
            who: "wyco",
            lines: ["You weren't asked", "Requested by Agent (claude)", "name of unit: Update 3"],
        });
        const refused = say({ ...policy, outcome: "denied", requested_by: agent });
        assert.ok(!refused.lines.includes("You weren't asked"));
        assert.deepEqual(say({ ...agent, trace: undefined }), { who: "Agent (claude)", lines: [] });
    });

    it("names a unit once", () => {
        assert.deepEqual(say({}), { who: "name of unit", lines: ["Update 3"] });
        const asked = say({ actor: "user", actor_id: "user", requested_by: { actor: "unit", actor_id: "unit" } });
        assert.deepEqual(asked.lines, ["Requested by name of unit", "Update 3"]);
    });

    it("says when a call wasn't asked about, and what the user chose", () => {
        const details = (...unasked: AskReason[]) => ({ details: { unasked } });
        assert.deepEqual(say(details("untrusted")).lines, ["You switched its question off", "Update 3"]);
        const allowed = say({ ...agent, trace: undefined, ...details("sensitive") });
        assert.deepEqual(allowed.lines, ["You let agents do this without asking"]);
        // Starting an app that does nothing else than what agents may do anyway
        const started = (asked: boolean) => say({ ...agent, trace: undefined, details: { asked } }).lines;
        assert.deepEqual([started(false), started(true)], [["You weren't asked"], []]);
        const user = { actor: "user" as const, actor_id: "user", trace: undefined };
        const chosen = say({ ...user, ...details("always", "confirm") }).lines;
        assert.equal(chosen.length, 2);
        assert.match(chosen[0]!, /^No longer asks about: Actions/);
        assert.deepEqual(say({ ...user, ...details() }).lines, ["Asks about everything again"]);
        assert.deepEqual(say({ ...user, details: { choice: "one_hour" } }).lines, ["You chose: Go ahead for 1 hour"]);
    });

    it("says what the user answered to an app that wanted the light", () => {
        const line = (handover: string, over: string | null = "cpu-temperature") => {
            const details = { unit_id: "build-light", over, handover };
            return say({ actor: "user", actor_id: "user", trace: undefined, details }).lines;
        };
        assert.deepEqual(line("no"), ["Not for Build light"]);
        assert.deepEqual(line("one_hour"), ["For Build light, for 1 hour"]);
        assert.deepEqual(line("until_done"), ["For Build light, until it's done"]);
        assert.deepEqual(line("always"), ["Build light may always interrupt CPU temperature"]);
        assert.deepEqual(line("always", null), ["For Build light, until it's done"]);
    });

    it("says which apps the user dropped", () => {
        const line = (details: object) => say({ actor: "user", actor_id: "user", trace: undefined, details }).lines;
        const dropped = ["room-modes", null];
        assert.deepEqual(line({ unit_id: "cpu", dropped }), ["Back to CPU, without Room modes, An agent"]);
        assert.deepEqual(line({ dropped }), ["Without Room modes, An agent"]);
    });

    it("gives only the ID if it can't tell which unit had it", () => {
        assert.equal(say({ trace: undefined }).who, "unit");
    });

    it("mentions the granting update only when it is another one", () => {
        assert.deepEqual(say({}, 2).lines, ["Update 3, access from update 2"]);
        assert.deepEqual(say({}, 3).lines, ["Update 3"]);
    });
});

describe("Who has a device", () => {
    const light = (over: Partial<DeviceStatus> = {}): DeviceStatus => ({
        source: "lighting",
        name: "the light",
        stack: [],
        asking: [],
        refused: [],
        locked: null,
        problem: null,
        priorities: [],
        ...over,
    });
    const place = (unit_id: string | null, until: number | null = null) => ({ id: `place of ${unit_id}`, unit_id, until });
    const request = (over: Partial<DeviceRequest> = {}): DeviceRequest => ({
        id: "w1",
        unit_id: "build-light",
        since: 1,
        ...over,
    });
    const minutes = (n: number) => ({ locked: { until: n * 60_000 } });

    it("says it in one line", () => {
        const say = (over: Partial<DeviceStatus>) => deviceLine(light(over), 0);
        const stack = [place("room-modes"), place("room-status"), place("cpu"), place(null)];
        assert.equal(say({}), "No app is using the light");
        assert.equal(say({ stack: stack.slice(0, 1) }), "The light: Room modes");
        assert.equal(say({ stack: stack.slice(0, 2) }), "The light: Room modes, then Room status");
        assert.equal(say({ stack }), "The light: Room modes, then Room status and 2 more");
        assert.equal(say({ stack: stack.slice(3) }), "The light: An agent");
        assert.equal(say({ locked: { until: null } }), "The light is locked");
        assert.equal(say(minutes(60)), "The light is locked, 1 hour left");
        assert.equal(say(minutes(125)), "The light is locked, 2 hours 5 minutes left");
        assert.equal(say(minutes(0.2)), "The light is locked, 1 minute left");
    });

    it("says why it doesn't respond, also in the title of the app that has it", () => {
        const problem = "The light relay can't be reached";
        assert.equal(deviceProblem(light()), null);
        assert.equal(deviceProblem(light({ problem })), "The light isn't responding: The light relay can't be reached");
        const stack = [place("room-modes"), place("cpu")];
        const labels = (over: Partial<DeviceStatus>) =>
            ["room-modes", "cpu", "tv"].map((id) => deviceLabel(light({ stack, ...over }), id));
        assert.deepEqual(labels({ problem }), ["No answer from the light", "Waiting for the light", null]);
        assert.deepEqual(labels({}), ["Has the light", "Waiting for the light", null]);
    });

    it("says in the title of each app whether it has it, or why not", () => {
        const stack = [place("room-modes"), place("cpu"), place(null)];
        const refused = ["cpu", "tv"];
        const labels = (over: Partial<DeviceStatus>) =>
            ["room-modes", "cpu", "build-light", "tv", "other"].map((id) => deviceLabel(light(over), id));
        assert.deepEqual(labels({ stack, refused, asking: [request()] }), [
            "Has the light",
            "Waiting for the light",
            "Asks for the light",
            "Without the light",
            null,
        ]);
        assert.deepEqual(labels({ refused, locked: { until: null } }), [null, "Light locked", null, "Light locked", null]);
        assert.equal(deviceLabel(light({ name: "desk lamp", stack }), "cpu"), "Waiting for desk lamp");
        assert.equal(deviceLabel(light({ name: "desk lamp", refused, locked: { until: null } }), "cpu"), "Desk lamp locked");
    });

    it("lists the apps with their turn", () => {
        const stack = [place("room-modes", 42 * 60_000), place(null), place("cpu"), place("tv")];
        assert.deepEqual(
            deviceStack(light({ stack }), 0).map(({ name, turn }) => [name, turn]),
            [
                ["Room modes", "Has it now, 42 minutes left"],
                ["An agent", "Next"],
                ["CPU", "After that"],
                ["TV", "After that"],
            ],
        );
    });

    it("shows a device only if an approved app can change it, or the user has something to undo", () => {
        const reads = (id: string) => [use({ id })];
        const acts = (id: string) => [use({ id, shape: "action", asks_when: "never" })];
        const shown = (over: Partial<DeviceStatus>, unitOver: Partial<UnitSummary> = {}) =>
            shownDevices([light(over)], [unit("cpu", unitOver)]).length;
        assert.equal(shown({}, { access: acts("lighting.color") }), 0);
        assert.equal(shown({}, { approved_access: acts("lighting.color") }), 1);
        assert.equal(shown({}, { approved_access: reads("lighting.state") }), 0);
        assert.equal(shown({}, { approved_access: acts("lighting-2.color") }), 0);
        assert.equal(shown({ locked: { until: null } }), 1);
        assert.equal(shown({ priorities: [{ unit_id: "a", over: "b" }] }), 1);
    });

    it("starts a program once it is allowed, but not one that changes the light, or that another one starts", () => {
        const starts = (over: Partial<UnitSummary>, ...others: UnitSummary[]) =>
            startsOnceAllowed(unit("cpu", { access: [], ...over }), [unit("cpu"), ...others], [light()]);
        assert.equal(starts({}), true);
        assert.equal(starts({ access: [use({ id: "lighting.state" })] }), true);
        assert.equal(starts({ access: [use({ id: "notes.add", shape: "action", asks_when: "tainted" })] }), true);
        assert.equal(starts({ access: [use({ id: "lighting.color", shape: "action", asks_when: "tainted" })] }), false);
        const mode = use({ id: "mode", shape: "stream", asks_when: "tainted", start: true, changes: ["lighting.color"] });
        assert.equal(starts({ access: [mode] }), false);

        for (const [start, isLeftToIt] of [[undefined, true], [true, true], [false, false]] as const) {
            const user = unit("panel", { access: [use({ id: "cpu", start })] });
            assert.equal(starts({}, user), !isLeftToIt, String(start));
        }
    });

    it("asks about each app that wants it, the first one first", () => {
        const stack = [place("cpu-temperature")];
        const questions = deviceQuestions([light({ stack, asking: [request({ id: "later", since: 5 }), request()] })]);
        assert.deepEqual(questions.map(({ id }) => id), ["w1", "later"]);

        const ask = (holder: string | null) => deviceQuestion({ ...request(), device: light({ stack: [place(holder)] }) });
        const later = " If you say “Not now”, Build light has its turn once nobody else needs the light.";
        assert.deepEqual(ask("cpu-temperature"), {
            title: "Let Build light use the light?",
            text: `CPU temperature is using the light right now, and goes on afterwards.${later}`,
        });
        assert.match(ask("build-light").text, /^Build light, open in another window, is using/);
        assert.equal(ask(null).text, `An agent changed the light, and it stays like that until you allow this.${later}`);
    });
});

describe("what the user can turn off", () => {
    const read = { tier: "full" };
    const optional = { tier: "full", optional: true };
    const access = (id: string, over: Partial<UnitAccess> = {}): UnitAccess =>
        ({ id, source: id.split(".")[0], description: id, shape: "request", labels: [], asks: "none", reasons: [], ...over }) as UnitAccess;
    const off = (id: string) => ({ grant: optional, access: access(id) });
    const using = (id: string, uses: UnitManifest["uses"], over: Partial<UnitSummary> = {}) =>
        unit(id, { manifest: manifest(uses), access: Object.keys(uses).map((used) => access(used)), ...over });

    it("stays in the list, as off, and is only marked where that is a change", () => {
        const now = manifest({ "a.read": read });
        const shown = (approved: UnitManifest | null, before: string[], after: string[]) => {
            const turnedOff = { before: before.map(off), after: after.map(off) };
            const { grants, removed } = diffGrants(approved, now, undefined, turnedOff);
            assert.deepEqual(removed, []);
            return grants.map(({ grant, change, isOff }) => `${grant.id} ${change}${isOff ? " off" : ""}`);
        };
        assert.deepEqual(shown(null, [], ["b.send"]), ["a.read same", "b.send same off"]);
        assert.deepEqual(shown(now, ["b.send"], ["b.send"]), ["a.read same", "b.send same off"]);
        const was = manifest({ "a.read": read, "b.send": optional });
        assert.deepEqual(shown(was, [], ["b.send"]), ["a.read same", "b.send changed off"]);
        const nowNeeded = manifest({ "a.read": read, "b.send": read });
        assert.deepEqual(diffGrants(was, nowNeeded).grants.map(({ change }) => change), ["same", "same"]);
    });

    it("is folded away where a unit further up says the same", () => {
        const view = using("view", { "a.read": read, "b.send": optional });
        const feed = using("feed", { "a.read": read, "b.send": read, "c.read": read });
        const covered = (...shown: UnitSummary[]) => [...coveredAbove(shown).get("feed")!];
        // Whether it is optional makes no difference to what it does
        assert.deepEqual(covered(view, feed), ["a.read", "b.send"]);
        assert.deepEqual(covered(feed, view), []);

        const without = using("view", { "a.read": read }, { turned_off: [off("b.send")] });
        assert.deepEqual(covered(without, feed), ["a.read"], "nothing that is off covers it");
        const other = using("view", { "a.read": { ...read, max_calls_per_minute: 5 } });
        assert.deepEqual(covered(other, feed), []);
        const asks = using("view", { "b.send": read }, { access: [access("b.send", { asks: "per_invocation" })] });
        assert.deepEqual(covered(asks, feed), []);
    });

    it("leaves each thing once to choose from for declining, and only what is asked about", () => {
        const uses = { "a.read": read };
        const view = using("view", { ...uses, "b.send": optional });
        const before = { approved_manifest: manifest(uses), approved_access: [access("a.read")] };
        const feed = using("feed", { ...uses, "b.send": read, "c.read": read }, before);
        assert.deepEqual(linesOf([view, feed]).map(({ unitId, id }) => `${unitId} ${id}`), [
            "view a.read",
            "view b.send",
            "feed c.read",
        ]);
        assert.deepEqual(linesOf([using("same", uses, before)]), []);
    });

    it("says that the user turned it on, whatever update that was in", () => {
        const origin = { capability_id: "a.read", granted_by: { id: "rev_1", number: 2, decision: null }, turned_on_at: 0 };
        assert.match(accessOrigin(origin)!, /^You turned this on, on /);
    });

    it("is changed one at a time", () => {
        assert.deepEqual(turnedOffWith([off("a.read")], "b.send", false), ["a.read", "b.send"]);
        assert.deepEqual(turnedOffWith([off("a.read"), off("b.send")], "a.read", true), ["b.send"]);
    });

    it("is put into words in the history", () => {
        const linesFor = (details: Record<string, unknown>) =>
            whoDecided({ actor: "user", outcome: "granted", details } as unknown as DecisionRecord, (id) => id).lines;
        assert.deepEqual(linesFor({ turned_off: ["web.search", "a.read"] }), ["Without web.search, a.read"]);
        assert.deepEqual(linesFor({ turned_off: [] }), ["With everything that it can use"]);
        assert.deepEqual(linesFor({ unwanted: ["web.search"] }), ["You didn't want web.search"]);
    });
});
