import type { AskReason, CapabilityDescriptor } from "@wyco/core";
import { startedBy, stoppedBy, unitTitle } from "@wyco/core/shell";
import type { AgentAction, AgentChoice } from "./api.js";
import { duration, nameOfCall } from "./describe.ts";

/** In the order of a list: from the least strict to the strictest. */
const CHOICES: readonly AgentChoice[] = ["allow", "one_hour", "ask", "block"];

type Catalogue = ReadonlyMap<string, CapabilityDescriptor>;

/** Actions that the user finds under one heading. */
export interface AgentActionGroup {
    source: string;
    title: string;
    actions: AgentAction[];
}

/** The user's apps first, because agents start those most often. */
export function groupsOf(actions: readonly AgentAction[]): AgentActionGroup[] {
    const others = [...new Set(actions.map(({ source }) => source))].filter((source) => source !== "units").sort();
    return ["units", ...others]
        .map((source) => ({
            source,
            title: source === "units" ? "Your apps" : source,
            actions: actions.filter((action) => action.source === source),
        }))
        .filter((group) => group.actions.length > 0);
}

/** What an agent does, such as "Start Focus mode". The words of a source are in quotes. */
export function actionTitle(id: string, source: string, catalogue: Catalogue): string {
    const [started, stopped] = [startedBy(id), stoppedBy(id)];
    if (started !== undefined) {
        return `Start ${unitTitle(started)}`;
    }
    if (stopped !== undefined) {
        return `Stop ${unitTitle(stopped)}`;
    }
    return source === "units" ? `Use ${unitTitle(id)}` : nameOfCall(id, catalogue);
}

const WHY_ASK: Record<AskReason, string> = {
    always: "Needs your OK each time",
    sensitive: "Sends data out of this computer",
    untrusted: "Text that an agent has read could be behind it",
    confirm: "Needs your OK",
};

/** Why wyco asks before an action, or doesn't. */
export function whyAsk({ source, reasons, choices, rule }: AgentAction): string {
    if (choices.length === 0) {
        return "Blocked in wyco.yaml";
    }
    // The other reasons say more
    const shown = reasons.length > 1 ? reasons.filter((reason) => reason !== "untrusted") : reasons;
    if (shown.length > 0) {
        return shown.map((reason) => WHY_ASK[reason]).join(". ");
    }
    if (source !== "units") {
        return "Does no harm, says its source";
    }
    return rule === "ask" ? "Does something that you keep agents from" : "Only does what agents may do anyway";
}

/** What counts for an action, as one of the choices. */
export function choiceOf({ rule, until }: AgentAction): AgentChoice {
    return rule === "allow" && until !== null ? "one_hour" : rule;
}

/** What can be chosen for all of these at once, and what counts for all now. Null if that differs. */
export function commonChoices(actions: readonly AgentAction[]): { choices: AgentChoice[]; current: AgentChoice | null } {
    const open = actions.filter(({ choices }) => choices.length > 0);
    const [current, ...others] = new Set(open.map(choiceOf));
    return {
        choices: CHOICES.filter((choice) => open.length > 0 && open.every(({ choices }) => choices.includes(choice))),
        current: current && others.length === 0 ? current : null,
    };
}

/** What agents may do for now without asking, although it can do harm. */
export function riskyActions(actions: readonly AgentAction[]): AgentAction[] {
    return actions.filter(({ rule, reasons }) => rule === "allow" && reasons.some((reason) => reason !== "untrusted"));
}

/** How long agents may still do the last of these. */
export function riskLine(risky: readonly AgentAction[], now = Date.now()): string {
    return `${duration(Math.max(...risky.map(({ until }) => until ?? now)) - now)} left`;
}
