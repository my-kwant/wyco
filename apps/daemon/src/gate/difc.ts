import type {
    ApplicationManifest,
    CallerChannel,
    CapabilityDescriptor,
    CapabilityEffect,
    CapabilityLabel,
    ConfirmationMode,
    ManifestCapabilityGrant,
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
 * Computes required confirmation level for a capability called by a running Application.
 * Combining any `sensitive` capability with any `external` capability in `wyco.json` forces
 * `per_invocation` on the external call; adding `untrusted` raises it to `typed_confirm`.
 */
export function requiredConfirmationForApp(
    manifest: ApplicationManifest,
    cap: { labels: readonly CapabilityLabel[]; effect: CapabilityEffect },
    grant: ManifestCapabilityGrant,
    registry: ReadonlyMap<string, CapabilityDescriptor>,
): ConfirmationMode {
    let required: ConfirmationMode = grant.confirm ?? "none";

    if (cap.effect === "destructive") {
        required = maxConfirmation(required, "per_invocation");
    }

    const appHas = (label: CapabilityLabel) =>
        manifest.capabilities.some((g) => registry.get(g.id)?.labels.includes(label));
    const isExternal = cap.labels.includes("external");

    if (appHas("sensitive") && isExternal) {
        required = maxConfirmation(required, "per_invocation");
    }
    if (
        appHas("sensitive") &&
        appHas("untrusted") &&
        (isExternal || cap.effect === "destructive")
    ) {
        required = maxConfirmation(required, "typed_confirm");
    }

    return required;
}
