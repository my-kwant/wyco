import crypto from "node:crypto";
import type {
    ApplicationManifest,
    CallerChannel,
    CapabilityDescriptor,
    ConfirmationMode,
    ExposureSource,
    ExposureState,
    ManifestCapabilityGrant,
    TaintLabel,
} from "@wyco/core";

export class ErrCannotEndorseUntrusted extends Error {
    readonly code = "CANNOT_ENDORSE_UNTRUSTED";

    constructor(sourceId: string) {
        super(
            `Cannot declassify untrusted source "${sourceId}": humans cannot reliably audit text for prompt injections`,
        );
        this.name = "ErrCannotEndorseUntrusted";
    }
}

const CONFIRM_RANK: Record<ConfirmationMode, number> = {
    none: 0,
    per_invocation: 1,
    typed_confirm: 2,
};

export function maxConfirmation(a: ConfirmationMode, b: ConfirmationMode): ConfirmationMode {
    return CONFIRM_RANK[a] >= CONFIRM_RANK[b] ? a : b;
}

export interface RecordReadInput {
    capability_id: string;
    labels: readonly ("sensitive" | "untrusted" | "external")[];
    disclosure_tier_id: string;
    preview: string;
}

/**
 * Persistent 2-bit DIFC exposure tracker for agent sessions and applications.
 * - Sessions persist across MCP reconnects until explicitly reset by the user.
 * - `sensitive` sources may be declassified after user preview.
 * - `untrusted` sources can NEVER be cleared (`ErrCannotEndorseUntrusted`).
 */
export class ExposureTracker {
    private readonly sessions = new Map<string, ExposureState>();

    getOrCreateSession(sessionId?: string): ExposureState {
        const id = sessionId && sessionId.trim().length > 0 ? sessionId : `sess_${crypto.randomUUID()}`;
        let state = this.sessions.get(id);
        if (!state) {
            state = {
                session_id: id,
                has_private_data: false,
                has_untrusted_input: false,
                sources: [],
            };
            this.sessions.set(id, state);
        }
        return structuredClone(state);
    }

    /** Explicit user-initiated session reset from the Trusted Shell. */
    resetSession(sessionId: string): ExposureState {
        const fresh: ExposureState = {
            session_id: sessionId,
            has_private_data: false,
            has_untrusted_input: false,
            sources: [],
        };
        this.sessions.set(sessionId, fresh);
        return structuredClone(fresh);
    }

    recordAgentRead(sessionId: string, read: RecordReadInput): ExposureState {
        const state = this.ensureMutableSession(sessionId);
        const taintLabels = read.labels.filter(
            (l): l is TaintLabel => l === "sensitive" || l === "untrusted",
        );

        for (const label of taintLabels) {
            const source: ExposureSource = {
                source_id: `src_${crypto.randomUUID()}`,
                capability_id: read.capability_id,
                label,
                disclosure_tier_id: read.disclosure_tier_id,
                preview: read.preview,
                declassified: false,
            };
            state.sources.push(source);
            if (label === "sensitive") state.has_private_data = true;
            if (label === "untrusted") state.has_untrusted_input = true;
        }

        return structuredClone(state);
    }

    declassifySource(
        sessionId: string,
        sourceId: string,
    ): { state: ExposureState; source: ExposureSource } {
        const state = this.ensureMutableSession(sessionId);
        const src = state.sources.find((s) => s.source_id === sourceId);
        if (!src) {
            throw new Error(`Exposure source "${sourceId}" not found in session "${sessionId}"`);
        }

        if (src.label === "untrusted") {
            throw new ErrCannotEndorseUntrusted(sourceId);
        }

        src.declassified = true;
        state.has_private_data = state.sources.some(
            (s) => s.label === "sensitive" && !s.declassified,
        );

        return {
            state: structuredClone(state),
            source: structuredClone(src),
        };
    }

    /**
     * Computes required confirmation level for a direct agent MCP call under the
     * locked v1 2-bit DIFC escalation matrix.
     */
    requiredConfirmationForAgent(
        sessionId: string,
        cap: Pick<CapabilityDescriptor, "labels" | "effect">,
        channel: CallerChannel,
    ): ConfirmationMode {
        const state = this.ensureMutableSession(sessionId);
        const isSensitive = cap.labels.includes("sensitive");
        const isExternal = cap.labels.includes("external");
        const isMutating = cap.effect === "mutating";
        const isDestructive = cap.effect === "destructive";

        let required: ConfirmationMode = "none";

        if (isDestructive) {
            required = maxConfirmation(required, "per_invocation");
        }
        if (state.has_private_data && isExternal) {
            required = maxConfirmation(required, "per_invocation");
        }
        if (
            state.has_untrusted_input &&
            (isMutating || isExternal || (isSensitive && channel === "agent"))
        ) {
            required = maxConfirmation(required, "per_invocation");
        }
        if (state.has_private_data && state.has_untrusted_input && (isExternal || isDestructive)) {
            required = maxConfirmation(required, "typed_confirm");
        }

        return required;
    }

    /**
     * Computes required confirmation level for a capability called by a running Application.
     * Enforces app-level DIFC: combining any `sensitive` capability with any `external`
     * capability in `wyco.json` forces `per_invocation` confirmation on the external call.
     */
    requiredConfirmationForApp(
        manifest: ApplicationManifest,
        cap: Pick<CapabilityDescriptor, "id" | "labels" | "effect">,
        grant: ManifestCapabilityGrant,
        registry: ReadonlyMap<string, CapabilityDescriptor>,
    ): ConfirmationMode {
        let required: ConfirmationMode = grant.confirm ?? "none";

        if (cap.effect === "destructive") {
            required = maxConfirmation(required, "per_invocation");
        }

        const appHasSensitive = manifest.capabilities.some((g) =>
            registry.get(g.id)?.labels.includes("sensitive"),
        );
        const appHasUntrusted = manifest.capabilities.some((g) =>
            registry.get(g.id)?.labels.includes("untrusted"),
        );
        const isExternal = cap.labels.includes("external");

        if (appHasSensitive && isExternal) {
            required = maxConfirmation(required, "per_invocation");
        }
        if (appHasSensitive && appHasUntrusted && (isExternal || cap.effect === "destructive")) {
            required = maxConfirmation(required, "typed_confirm");
        }

        return required;
    }

    private ensureMutableSession(sessionId: string): ExposureState {
        let state = this.sessions.get(sessionId);
        if (!state) {
            state = {
                session_id: sessionId,
                has_private_data: false,
                has_untrusted_input: false,
                sources: [],
            };
            this.sessions.set(sessionId, state);
        }
        return state;
    }
}
