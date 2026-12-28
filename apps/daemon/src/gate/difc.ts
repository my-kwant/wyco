import type {
    ApplicationManifest,
    CallerChannel,
    CapabilityDescriptor,
    CapabilityEffect,
    CapabilityLabel,
    ConfirmationMode,
    ManifestCapabilityGrant,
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
    let confirm: ConfirmationMode = "none";
    if (cap.effect === "destructive") {
        confirm = "typed_confirm"; // never relaxed by configuration
    } else if (!preapproved && (cap.effect === "mutating" || cap.labels.includes("external"))) {
        confirm = "per_invocation";
    }

    return {
        allowed: true,
        confirm,
        release: channel === "agent" && cap.labels.includes("sensitive") && !preapproved,
    };
}

/**
 * What the user is asked before an application makes this call, and which of the application's
 * labels are a reason for it. It depends on everything the
 * application is allowed to read, in any of its parts, and not on what it has read so far:
 * wyco cannot follow a value once a component has it.
 *
 * - `untrusted`: others may have steered what it does, so every change asks.
 * - `sensitive`: private data may be in what it sends, so every `external` call asks.
 * - Both: the user types the name for calls that are `external` or `destructive`.
 */
export function confirmationForApp(
    manifest: ApplicationManifest,
    cap: { labels: readonly CapabilityLabel[]; effect: CapabilityEffect },
    grant: ManifestCapabilityGrant,
    registry: ReadonlyMap<string, CapabilityDescriptor>,
): { mode: ConfirmationMode; because: TaintLabel[] } {
    const canRead = (label: CapabilityLabel) =>
        manifest.capabilities.some((g) => registry.get(g.id)?.labels.includes(label));
    const canReadUntrusted = canRead("untrusted");
    const canReadPrivate = canRead("sensitive");

    const isChange = cap.effect !== "none";
    const isDestructive = cap.effect === "destructive";
    const isExternal = cap.labels.includes("external");

    const isSteeredChange = canReadUntrusted && isChange;
    const canSendPrivate = canReadPrivate && isExternal;
    const isBoth = canReadUntrusted && canReadPrivate && (isExternal || isDestructive);

    let mode: ConfirmationMode = grant.confirm ?? "none";
    if (isDestructive || isSteeredChange || canSendPrivate) {
        mode = maxConfirmation(mode, "per_invocation");
    }
    if (isBoth) {
        mode = maxConfirmation(mode, "typed_confirm");
    }

    const because: TaintLabel[] = [];
    if (canSendPrivate || isBoth) {
        because.push("sensitive");
    }
    if (isSteeredChange || isBoth) {
        because.push("untrusted");
    }
    return { mode, because };
}
