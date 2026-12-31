import type { ApprovalStatus } from "@wyco/core";
import { runsPerCall } from "@wyco/core/shell";
import type { AgentStart } from "../units/caller.js";
import type { SlotProvider } from "../units/slots.js";
import type { ApprovalBroker, DecidedRequest } from "./approvals.js";
import type { AuditLog } from "./audit.js";
import type { CallingUnits, GateInvokeResult } from "./calls.js";
import { SlidingWindowRateLimiter } from "./ratelimit.js";

/** Enough to change one's mind. Each start is a new process. */
const MAX_UNASKED_PER_MINUTE = 20;

/** What runs the programs. */
export interface ProgramSwitch {
    switchOn(unitId: string, agentStart: AgentStart): Promise<void>;
    switchOff(unitId: string): Promise<void>;
}

interface SwitchParams {
    unitId: string;
    on: boolean;
    purpose: string;
    /** Self-reported label for the history. Never affects the decision. */
    actorId: string;
}

/** For how long agents may switch programs without asking. Null for until wyco stops. */
export interface FreeSwitching {
    until: number | null;
}

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Why a unit can't be switched, for an agent. */
function whyNotSwitchable(unitId: string, slot: SlotProvider | undefined): string | null {
    if (!slot) {
        return `There is no unit "${unitId}"`;
    }
    const { active, pausedBy } = slot;
    if (!active) {
        return `The user has to allow "${unitId}" first`;
    }
    if (active.manifest.runs === "screen") {
        return `"${unitId}" is a view. Open it with wyco.open_unit instead`;
    }
    if (runsPerCall(active.manifest)) {
        return `"${unitId}" runs once for each call. Call it with wyco.invoke instead`;
    }
    return pausedBy.length > 0 ? `"${unitId}" is paused, because something it uses changed` : null;
}

/**
 * Lets agents switch programs on and off that the user has approved. wyco asks the user each time, unless they
 * let agents do it without that for a while. This only saves the question: what a program may do is up to its
 * approval, and it still asks before the calls that ask.
 */
export class AgentSwitching {
    private readonly rateLimiter = new SlidingWindowRateLimiter();
    private programs?: ProgramSwitch;
    /** Kept in memory only, so it never outlasts wyco. */
    private free: FreeSwitching | null = null;

    constructor(
        private readonly units: CallingUnits,
        private readonly approvals: ApprovalBroker,
        private readonly audit: AuditLog,
    ) {}

    /** Null while wyco asks each time. */
    get freeSwitching(): FreeSwitching | null {
        if (this.free?.until && this.free.until <= Date.now()) {
            this.free = null;
        }
        return this.free;
    }

    /** Sets what switches the programs. */
    switchWith(programs: ProgramSwitch): void {
        this.programs = programs;
    }

    /** Lets agents switch programs without asking, until then or until wyco stops. */
    allowFreely(until: number | null): void {
        this.free = { until };
    }

    /** What agents switched on meanwhile goes on. */
    askAgain(): void {
        this.free = null;
    }

    /**
     * An agent wants to switch a program. It doesn't hear whether that was on already, or how long the switch
     * took: a program that can read private data could tell it something that way.
     */
    request(params: SwitchParams): GateInvokeResult {
        const { unitId, on, purpose, actorId } = params;
        const problem = whyNotSwitchable(unitId, this.units.getUnit(unitId)?.slot);
        if (problem) {
            return { status: "error", code: "NOT_SWITCHABLE", message: problem };
        }

        if (!this.freeSwitching) {
            const requestId = this.approvals.create({
                kind: "switch",
                status: "awaiting_confirmation",
                required: "per_invocation",
                target: unitId,
                actorId,
                purpose,
                input: { on },
                trace: this.units.activeTrace(unitId),
            });
            return { status: "awaiting_approval", required_confirmation: "per_invocation", request_id: requestId };
        }

        const limit = this.rateLimiter.checkAndConsume("agents", MAX_UNASKED_PER_MINUTE);
        if (!limit.allowed) {
            const message = `Agents can switch ${MAX_UNASKED_PER_MINUTE} times a minute without asking`;
            return { status: "rate_limited", retry_after_ms: limit.retryAfterMs, code: "RATE_LIMITED", message };
        }
        void this.switch(params, "unasked").catch((err: unknown) => {
            this.record(params, "denied", { asked: false, reason: "failed", message: messageOf(err) });
        });
        return { status: "ok" };
    }

    /** Switches a program after the user allowed it. */
    async runAllowed({ id, target, input, purpose, actorId }: DecidedRequest): Promise<{ status: ApprovalStatus }> {
        const { on } = input as { on: boolean };
        try {
            await this.switch({ unitId: target, on, purpose, actorId }, "allowed");
        } catch (err) {
            this.approvals.fail(id, messageOf(err));
            return { status: "failed" };
        }
        this.approvals.complete(id, "released");
        return { status: "released" };
    }

    private async switch(params: SwitchParams, agentStart: AgentStart): Promise<void> {
        const { unitId, on } = params;
        if (!this.programs) {
            throw new Error("Nothing runs programs here");
        }
        this.record(params, "granted", { asked: agentStart === "allowed" });
        await (on ? this.programs.switchOn(unitId, agentStart) : this.programs.switchOff(unitId));
    }

    private record(
        { unitId, on, purpose, actorId }: SwitchParams,
        outcome: "granted" | "denied",
        details: Record<string, unknown>,
    ): void {
        this.audit.record({
            actor: "agent",
            actor_id: actorId,
            purpose,
            action: `${on ? "switch_on" : "switch_off"}:${unitId}`,
            outcome,
            trace: this.units.activeTrace(unitId),
            details,
        });
    }
}
