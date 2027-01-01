import type {
    AskReason,
    AsksWhen,
    CapabilityLabel,
    ConfirmationMode,
    TaintLabel,
} from "@wyco/core";
import { confirmationMode } from "@wyco/core/shell";

const CONFIRM_RANK: Record<ConfirmationMode, number> = {
    none: 0,
    per_invocation: 1,
    typed_confirm: 2,
};

export function maxConfirmation(a: ConfirmationMode, b: ConfirmationMode): ConfirmationMode {
    return CONFIRM_RANK[a] >= CONFIRM_RANK[b] ? a : b;
}

export interface Askable {
    labels: readonly CapabilityLabel[];
    /** Missing for a call that only reads. */
    asks_when?: AsksWhen;
}

/**
 * Why the user is asked before a call, whoever makes it. `holds` are the labels of everything that the
 * caller can read, and not only of what it has read so far: wyco cannot follow a value once a unit has
 * it. `wanted` is what the author of the unit asked for.
 */
export function reasonsToAsk(
    { labels, asks_when: asksWhen }: Askable,
    holds: ReadonlySet<CapabilityLabel>,
    wanted: ConfirmationMode = "none",
): AskReason[] {
    const reasons: AskReason[] = [];
    if (holds.has("sensitive") && labels.includes("external")) {
        reasons.push("sensitive");
    }
    if (holds.has("untrusted") && (asksWhen === "tainted" || asksWhen === "always")) {
        reasons.push("untrusted");
    }
    if (asksWhen === "always") {
        reasons.push("always");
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
export const AGENT_HOLDS: ReadonlySet<CapabilityLabel> = new Set(["sensitive", "untrusted"]);
