import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ApplicationManifest, CapabilityDescriptor } from "@wyco/core";
import type { RevisionSummary } from "../src/api.ts";
import {
    changeLines,
    diffGrants,
    disclose,
    factsOf,
    leafFields,
    reachOf,
    reveal,
    revisionOutcome,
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
