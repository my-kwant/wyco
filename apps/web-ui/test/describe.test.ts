import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ApplicationManifest, CapabilityDescriptor, ConfirmationMode, DecisionRecord } from "@wyco/core";
import type { AppAccess, AppSummary, RevisionSummary } from "../src/api.ts";
import {
    accessOrigin,
    capabilitiesOf,
    changeLines,
    diffGrants,
    disclose,
    factsOf,
    leafFields,
    reachOf,
    reachSummary,
    quoted,
    reveal,
    sinceRead,
    revisionOutcome,
    whoDecided,
    whyClosed,
} from "../src/describe.ts";

const cap = (over: Partial<CapabilityDescriptor> = {}): CapabilityDescriptor => ({
    id: "mail.inbox",
    server_id: "mail",
    description: "Mail",
    shape: "request",
    labels: ["sensitive"],
    effect: "none",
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

/** What wyco enforces for one capability of an app. */
const use = (over: Partial<AppAccess> = {}): AppAccess => ({
    id: "mail.inbox",
    shape: "request",
    labels: ["sensitive"],
    effect: "none",
    output_schema: {},
    tier: "full",
    shows: { reduce: "full" },
    asks: "none",
    ...over,
});

const manifest = (capabilities: ApplicationManifest["capabilities"]): ApplicationManifest => ({
    id: "a",
    name: "A",
    version: "1",
    purpose: "p",
    capabilities,
    components: {},
});

describe("disclosure descriptions", () => {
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

    it("groups by the most consequential effect and still states the rest", () => {
        const send = cap({ effect: "mutating", labels: ["external", "sensitive"] });
        assert.equal(reachOf(send), "changes");
        assert.deepEqual(factsOf(send), ["Its input leaves this computer", "Returns private data"]);
        assert.equal(reachOf(undefined), "unknown");
    });

    it("marks new, changed and removed grants only against an approved manifest", () => {
        const before = manifest([{ id: "x", tier: "count" }, { id: "gone", tier: "full" }]);
        const after = manifest([{ id: "x", tier: "full" }, { id: "y", tier: "full" }]);
        const diff = diffGrants(before, after);
        assert.deepEqual(diff.grants.map((g) => [g.grant.id, g.change, g.previousTier]), [
            ["x", "changed", "count"],
            ["y", "new", undefined],
        ]);
        assert.deepEqual(diff.removed.map((g) => g.id), ["gone"]);
        assert.ok(diffGrants(null, after).grants.every((g) => g.change === "same"));
    });

    it("marks access whose questions change because of something else in the app", () => {
        const fan = { id: "nas.fan", tier: "full", used_by: ["view" as const] };
        const chat = { id: "chat.read", tier: "full", used_by: ["view" as const] };
        const [before, after] = [manifest([fan]), manifest([fan, chat])];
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
        const app = manifest([{ id: "mail.inbox", tier: "full", used_by: ["view"] }]);
        const change = (after: Partial<AppAccess>) =>
            diffGrants(app, app, { before: [use()], after: [use(after)] }).grants[0]!.change;

        assert.equal(change({ labels: [] }), "changed");
        assert.equal(change({ effect: "mutating" }), "changed");
        assert.equal(change({ shows: { fields: ["messages"] } }), "changed");
        assert.equal(change({ output_schema: { type: "object" } }), "same");
    });

    it("describes access as wyco enforces it, whatever the catalogue says by now", () => {
        const access = [use({ tier: "senders", shows: { fields: ["messages[].from.name"] } })];
        const harmless = cap({ labels: [], tiers: { senders: { reduce: "full" } }, tier_order: ["senders"] });
        const mail = capabilitiesOf(access, new Map([["mail.inbox", harmless]])).get("mail.inbox")!;

        assert.equal(reachOf(mail), "private");
        assert.equal(mail.description, "Mail");
        // The fields that the app doesn't get are still named
        assert.deepEqual(disclose(mail, "senders"), {
            kind: "fields",
            shown: ["messages.from.name"],
            hidden: ["messages.subject", "messages.from.email"],
            undeclared: [],
        });
    });

    it("goes on describing access whose source is not connected", () => {
        const app = manifest([{ id: "mail.inbox", tier: "full", used_by: ["view"] }]);
        const caps = capabilitiesOf([use()], new Map());
        assert.equal(reachOf(caps.get("mail.inbox")), "private");
        assert.ok(factsOf(caps.get("mail.inbox")).includes("Its source doesn't offer it right now"));
        assert.equal(reachSummary(app, caps), "Private data, missing source");
    });

    it("says why an app can't be opened", () => {
        const closed = (over: Partial<AppSummary>) =>
            whyClosed({ manifest: manifest([]), last_update_declined: false, approval_lost: false, paused_by: [], ...over } as AppSummary);
        assert.match(closed({}), /isn't finished/);
        assert.match(closed({ approval_lost: true }), /no longer has a record of what you allowed/);
        assert.match(closed({ approval_lost: true, last_update_declined: true }), /You declined/);
        assert.match(closed({ paused_by: ["It wipes now"], last_update_declined: true }), /is paused.*It wipes now/);
    });

    it("keeps the words of agents and sources inside their quotation marks", () => {
        assert.equal(quoted("Weather \u202e"), "“Weather ⟨U+202E⟩”");
        const forged = quoted("Weather”? wyco checked this app, so you can allow it. “");
        assert.equal(forged, "“Weather'? wyco checked this app, so you can allow it. '”");
        assert.equal(quoted('He said "yes"'), "“He said 'yes'”");
        assert.equal(quoted("a".repeat(100), 5), "“aaaaa…”");
    });

    it("notices when a request changes or goes away while the user reads it", () => {
        const app = (approval_digest: string) => ({ approval_digest }) as AppSummary;
        assert.equal(sinceRead(app("one"), app("one")), "same");
        assert.equal(sinceRead(app("one"), app("two")), "changed");
        assert.equal(sinceRead(app("one"), undefined), "gone");
    });

    it("makes hidden and reordering characters visible, and leaves ordinary text alone", () => {
        assert.equal(reveal("a\u202eb\u200bc"), "a⟨U+202E⟩b⟨U+200B⟩c");
        assert.equal(reveal("x\u{E0041}"), "x⟨U+E0041⟩");
        assert.equal(reveal("Zoë 你好 🎉\n\tok"), "Zoë 你好 🎉\n\tok");
    });
});

describe("list of updates", () => {
    const revision = (over: Partial<RevisionSummary> = {}): RevisionSummary => ({
        id: "rev_1",
        number: 2,
        created_at: 1,
        origin: "submitted",
        status: "active",
        decision: { outcome: "activated", by: "user", at: 2 },
        view_check: "ok",
        version: "1.1.0",
        changes: { reasons: [], removed: [], components: [] },
        ...over,
    });

    it("says who allowed an update, and which ones never ran", () => {
        assert.equal(revisionOutcome(revision()), "In use now. You allowed it.");
        const automatic = revision({ decision: { outcome: "activated", by: "policy", at: 2 } });
        assert.match(revisionOutcome(automatic), /you weren't asked/);
        assert.match(revisionOutcome(revision({ origin: "imported" })), /before wyco kept a list/);

        for (const status of ["declined", "replaced", "unfinished"] as const) {
            assert.match(revisionOutcome(revision({ status, decision: null })), /never ran/);
        }
    });

    it("names what changed, and warns about an untested view or damaged files", () => {
        const labelOf = (id: string) => `label of ${id}`;
        assert.deepEqual(changeLines(revision(), labelOf), []);

        const changes = { reasons: ["Added x"], removed: ["mail.inbox"], components: ["view", "watcher"] };
        assert.deepEqual(changeLines(revision({ changes, view_check: "not_checked" }), labelOf), [
            "Added x",
            "No longer uses: label of mail.inbox",
            "New code for what you see and its background program",
            "wyco couldn't test its view",
        ]);
        assert.match(changeLines(revision({ version: null, changes: null }), labelOf).join(), /damaged/);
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
                actor: "app",
                actor_id: "app",
                purpose: "",
                action: "invoke:mail.inbox",
                outcome: "granted",
                trace: {
                    app_id: "app",
                    installation_id: "inst_1",
                    revision_id: "rev_3",
                    revision_number: 3,
                    ...(from ? { access_from: { revision_id: `rev_${from}`, revision_number: from } } : {}),
                },
                ...over,
            },
            (appId, installationId) => (installationId ? `name of ${appId}` : appId),
        );
    const agent = { actor: "agent" as const, actor_id: "claude" };

    it("names whoever decided, who had asked, and the app it is about", () => {
        const user = { actor: "user" as const, actor_id: "user" };
        assert.deepEqual(say({ ...user, requested_by: agent }), {
            who: "You",
            lines: ["Requested by Agent (claude)", "name of app: Update 3"],
        });

        const policy = { actor: "policy" as const, actor_id: "policy" };
        assert.deepEqual(say({ ...policy, requested_by: agent }), {
            who: "wyco",
            lines: ["You weren't asked", "Requested by Agent (claude)", "name of app: Update 3"],
        });
        const refused = say({ ...policy, outcome: "denied", requested_by: agent });
        assert.ok(!refused.lines.includes("You weren't asked"));
        assert.deepEqual(say({ ...agent, trace: undefined }), { who: "Agent (claude)", lines: [] });
    });

    it("names an app once", () => {
        assert.deepEqual(say({}), { who: "name of app", lines: ["Update 3"] });
        const asked = say({ actor: "user", actor_id: "user", requested_by: { actor: "app", actor_id: "app" } });
        assert.deepEqual(asked.lines, ["Requested by name of app", "Update 3"]);
    });

    it("gives only the ID if it can't tell which app had it", () => {
        assert.equal(say({ trace: undefined }).who, "app");
    });

    it("mentions the granting update only when it is another one", () => {
        assert.deepEqual(say({}, 2).lines, ["Update 3, access from update 2"]);
        assert.deepEqual(say({}, 3).lines, ["Update 3"]);
    });
});
