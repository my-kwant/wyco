import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CapabilityDescriptor } from "@wyco/core";
import {
    actionTitle,
    choiceOf,
    commonChoices,
    groupsOf,
    riskLine,
    riskyActions,
    whyAsk,
} from "../src/agentActions.ts";
import type { AgentAction } from "../src/api.ts";
import { choiceTitle } from "../src/describe.ts";

const MINUTE = 60_000;

const action = (id: string, over: Partial<AgentAction> = {}): AgentAction => ({
    id,
    source: id.includes(".") ? id.split(".")[0]! : "units",
    reasons: ["untrusted"],
    choices: ["allow", "one_hour", "ask", "block"],
    rule: "ask",
    until: null,
    ...over,
});
const restart = action("nas.restart", { reasons: ["untrusted", "always"], choices: ["one_hour", "ask", "block"] });
const search = action("web.search", { reasons: ["sensitive"], choices: ["one_hour", "ask", "block"] });
const light = action("home.light", { reasons: [], choices: ["allow", "ask", "block"], rule: "allow" });

describe("The list of what agents may do", () => {
    it("has the user's apps first, then each source", () => {
        const groups = groupsOf([restart, light, action("start:focus-mode"), action("home.alarm")]);
        assert.deepEqual(
            groups.map(({ title, actions }) => [title, actions.map(({ id }) => id)]),
            [
                ["Your apps", ["start:focus-mode"]],
                ["home", ["home.light", "home.alarm"]],
                ["nas", ["nas.restart"]],
            ],
        );
        assert.deepEqual(groupsOf([]), []);
    });

    it("names each action, with the words of a source in quotes", () => {
        const catalogue = new Map([["nas.restart", { description: "Restart a service" } as CapabilityDescriptor]]);
        const titles = ["start:focus-mode", "stop:focus-mode", "look-up"].map((id) => actionTitle(id, "units", catalogue));
        assert.deepEqual(titles, ["Start Focus mode", "Stop Focus mode", "Use Look up"]);
        assert.equal(actionTitle("nas.restart", "nas", catalogue), "“Restart a service”");
        assert.equal(actionTitle("nas.gone", "nas", catalogue), "nas.gone");
    });

    it("says why wyco asks, or why it doesn't", () => {
        assert.equal(whyAsk(restart), "Needs your OK each time");
        assert.equal(whyAsk(search), "Sends data out of this computer");
        assert.equal(whyAsk(action("home.alarm")), "Text that an agent has read could be behind it");
        assert.equal(whyAsk(light), "Does no harm, says its source");
        assert.equal(whyAsk({ ...restart, choices: [], rule: "block" }), "Blocked in wyco.yaml");
        const start = action("start:dim", { reasons: [] });
        assert.equal(whyAsk({ ...start, rule: "allow" }), "Only does what agents may do anyway");
        assert.equal(whyAsk(start), "Does something that you keep agents from");
    });

    it("shows what counts now as one of the choices, and for how long", () => {
        assert.deepEqual([choiceOf(light), choiceOf(restart)], ["allow", "ask"]);
        const until = 47 * MINUTE;
        assert.equal(choiceOf({ ...restart, rule: "allow", until }), "one_hour");
        assert.equal(choiceTitle("one_hour", until, 0), "Go ahead, 47 minutes left");
        assert.equal(choiceTitle("one_hour"), "Go ahead for 1 hour");
    });

    it("offers for several at once only what each of them can have", () => {
        assert.deepEqual(commonChoices([restart, search]), { choices: ["one_hour", "ask", "block"], current: "ask" });
        assert.deepEqual(commonChoices([restart, light]), { choices: ["ask", "block"], current: null });
        const denied = action("nas.format", { choices: [], rule: "block" });
        assert.deepEqual(commonChoices([restart, denied]), { choices: ["one_hour", "ask", "block"], current: "ask" });
        assert.deepEqual(commonChoices([denied]), { choices: [], current: null });
    });

    it("warns only about what can do harm, until the last of it ends", () => {
        const allowed = (one: AgentAction, minutes: number | null): AgentAction => ({
            ...one,
            rule: "allow",
            until: minutes && minutes * MINUTE,
        });
        const all = [light, allowed(action("home.alarm"), null), allowed(restart, 12), allowed(search, 47), search];
        const risky = riskyActions(all);
        assert.deepEqual(risky.map(({ id }) => id), ["nas.restart", "web.search"]);
        assert.equal(riskLine(risky, 0), "47 minutes left");
        assert.deepEqual(riskyActions([light, restart]), []);
    });
});
