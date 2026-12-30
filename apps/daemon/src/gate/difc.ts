import type {
    AskReason,
    CallerChannel,
    CapabilityEffect,
    CapabilityLabel,
    ConfirmationMode,
    TaintLabel,
} from "@wyco/core";
import { confirmationMode } from "@wyco/core/shell";
import type { AgentAccess } from "../sources/registry.js";

const CONFIRM_RANK: Record<ConfirmationMode, number> = {
    none: 0,
    per_invocation: 1,
    typed_confirm: 2,
};

export function maxConfirmation(a: ConfirmationMode, b: ConfirmationMode): ConfirmationMode {
    return CONFIRM_RANK[a] >= CONFIRM_RANK[b] ? a : b;
}

interface Askable {
    labels: readonly CapabilityLabel[];
    effect: CapabilityEffect;
}

/**
 * Why the user is asked before a call, whoever makes it. `holds` are the labels of everything that the
 * caller can read, and not only of what it has read so far: wyco cannot follow a value once a unit has
 * it. `wanted` is what the author of the unit asked for.
 */
export function reasonsToAsk(
    { labels, effect }: Askable,
    holds: ReadonlySet<CapabilityLabel>,
    wanted: ConfirmationMode = "none",
): AskReason[] {
    const reasons: AskReason[] = [];
    if (holds.has("sensitive") && labels.includes("external")) {
        reasons.push("sensitive");
    }
    if (holds.has("untrusted") && effect !== "none") {
        reasons.push("untrusted");
    }
    if (effect === "destructive") {
        reasons.push("destructive");
    }
    if (wanted !== "none") {
        reasons.push("confirm");
    }
    return reasons;
}

/** What the user is asked before a call, and which labels are a reason for it. */
export function confirmationFor(
    cap: Askable,
    holds: ReadonlySet<CapabilityLabel>,
    wanted: ConfirmationMode = "none",
): { mode: ConfirmationMode; because: TaintLabel[] } {
    const reasons = reasonsToAsk(cap, holds, wanted);
    const isTaint = (reason: AskReason) => reason === "sensitive" || reason === "untrusted";
    return { mode: confirmationMode(reasons, wanted), because: reasons.filter(isTaint) };
}

/** An agent may have read anything before, and wyco can't see what it remembers. */
const AGENT_HOLDS: ReadonlySet<CapabilityLabel> = new Set(["sensitive", "untrusted"]);

export type AgentCallPolicy =
    | { allowed: false; code: string; message: string }
    | {
          allowed: true;
          /** Decision needed before the call runs. */
          confirm: ConfirmationMode;
          /** Whether the user must release the result before the agent receives it. */
          release: boolean;
      };

/**
 * Direct agent call policy (design §4). A pure function of the capability, tier, channel and
 * the user's configured access. It never depends on what the agent did before.
 */
export function agentCallPolicy(
    cap: Askable,
    tierId: string,
    channel: CallerChannel,
    access?: AgentAccess,
): AgentCallPolicy {
    if (access === "deny") {
        return {
            allowed: false,
            code: "ACCESS_DENIED",
            message: "The user has not made this capability available to agents",
        };
    }
    if (channel === "view_only" && cap.effect !== "none") {
        return {
            allowed: false,
            code: "VIEW_ONLY_HAS_EFFECT",
            message: "view_only is limited to capabilities with no side effects",
        };
    }

    const preapproved = access?.allow_tiers.includes(tierId) ?? false;
    const { mode } = confirmationFor(cap, AGENT_HOLDS);
    // Settings never relax a destructive call
    const confirm = preapproved && cap.effect !== "destructive" ? "none" : mode;

    return {
        allowed: true,
        confirm,
        release: channel === "agent" && cap.labels.includes("sensitive") && !preapproved,
    };
}
