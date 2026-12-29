import type {
    CallerChannel,
    CapabilityEffect,
    CapabilityLabel,
    ConfirmationMode,
    TaintLabel,
} from "@wyco/core";
import type { AgentAccess } from "../sources/registry.js";

const CONFIRM_RANK: Record<ConfirmationMode, number> = {
    none: 0,
    per_invocation: 1,
    typed_confirm: 2,
};

export function maxConfirmation(a: ConfirmationMode, b: ConfirmationMode): ConfirmationMode {
    return CONFIRM_RANK[a] >= CONFIRM_RANK[b] ? a : b;
}

/**
 * What the user is asked before a call, whoever makes it, and which labels are a reason for it. `holds`
 * are those of everything that the caller can read, and not only of what it has read so far: wyco cannot
 * follow a value once a component has it. It never asks less than the author `wanted`.
 *
 * - Private data could leave: a caller that holds `sensitive` data makes an `external` call.
 * - Outside text could cause a change: a caller that holds `untrusted` data makes a call with an effect.
 * - The call is destructive. Only then the user types its name, and otherwise a click is enough.
 */
export function confirmationFor(
    cap: { labels: readonly CapabilityLabel[]; effect: CapabilityEffect },
    holds: ReadonlySet<CapabilityLabel>,
    wanted: ConfirmationMode = "none",
): { mode: ConfirmationMode; because: TaintLabel[] } {
    const because: TaintLabel[] = [];
    if (holds.has("sensitive") && cap.labels.includes("external")) {
        because.push("sensitive");
    }
    if (holds.has("untrusted") && cap.effect !== "none") {
        because.push("untrusted");
    }

    const needed = because.length > 0 ? "per_invocation" : "none";
    const mode = cap.effect === "destructive" ? "typed_confirm" : maxConfirmation(needed, wanted);
    return { mode, because };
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
    cap: { labels: readonly CapabilityLabel[]; effect: CapabilityEffect },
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
