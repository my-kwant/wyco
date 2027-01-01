import crypto from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
    returnsNothing,
    type ApprovalStatus,
    type AskReason,
    type CallerChannel,
    type CapabilityLabel,
    type ConfirmationMode,
    type RevisionTrace,
    type Signal,
    type SignalSource,
    type TaintLabel,
    type UnitManifest,
} from "@wyco/core";
import {
    PRESS_COUNTS_MS,
    confirmationMode,
    inControlId,
    runsPerCall,
    startedBy,
    takeControlId,
    takesControl,
    type ReportedPress,
} from "@wyco/core/shell";
import {
    auditTime,
    concat,
    defer,
    finalize,
    firstValueFrom,
    fromEvent,
    map,
    NEVER,
    of,
    ReplaySubject,
    share,
    switchMap,
    takeUntil,
    tap,
    throwError,
    throwIfEmpty,
    timeout,
    type Observable,
} from "rxjs";
import { originOf, pressNow, type AgentStart, type Caller, type Press, type Session } from "../units/caller.js";
import { SessionRegistry } from "../units/sessions.js";
import type { RunnableRevision, SlotProvider } from "../units/slots.js";
import {
    UNITS,
    type CapabilityInvoker,
    type CapabilityRegistry,
} from "../sources/registry.js";
import { accessInForce, callsOf, onlyPerCall, readableBy, type RecordedUnit } from "./access.js";
import { MAX_UNASKED_PER_MINUTE, type AgentPermissions } from "./agent-permissions.js";
import type { ApprovalBroker, DecidedRequest } from "./approvals.js";
import type { AuditLog, RecordDecisionInput } from "./audit.js";
import { BlockedCalls } from "./blocked.js";
import type { DeviceControl } from "./control.js";
import { AGENT_HOLDS, reasonsToAsk, type Askable } from "./difc.js";
import type { CapabilityUse } from "./environments.js";
import { projectValue } from "./projector.js";
import { SlidingWindowRateLimiter } from "./ratelimit.js";
import { askForTier, onlyTier } from "./tiers.js";
import { misfit, type SchemaValidator, type ValidationResult } from "./validator.js";

export interface ViewJsonEntry {
    id: string;
    session_id: string;
    capability_id: string;
    purpose: string;
    signal: Signal<unknown>;
    at: number;
}

export interface GateInvokeResult {
    status: "ok" | "awaiting_approval" | "rate_limited" | "error";
    signal?: Signal<unknown>;
    required_confirmation?: ConfirmationMode;
    /** Identifies the pending user decision. Never proof that it was approved. */
    request_id?: string;
    retry_after_ms?: number;
    channel?: CallerChannel;
    code?: string;
    message?: string;
}

export interface ShellErrorEntry {
    /** Missing for a call by an agent. */
    unit_id?: string;
    capability_id: string;
    message: string;
    at: number;
}

/** Larger results must use a narrower tier; nobody can meaningfully preview them. */
const MAX_RELEASE_BYTES = 256 * 1024;

/** How long an agent waits for a first value. A unit may have nothing to send for days. */
const AGENT_PATIENCE_MS = 60_000;

/** Raised instead of upstream errors, whose text may contain private values. */
const GENERIC_CALL_FAILURE = {
    code: "CALL_FAILED",
    message: "The capability call failed. Details are available to the user in the Trusted Shell.",
} as const;

export interface UnitCallParams {
    sessionId: string;
    capabilityId: string;
    input: unknown;
    /** Id of a confirmation the user already approved for this exact call. */
    confirmationId?: string;
    /** Which press of the user in the view this call follows, if any. Only the shell can say. */
    press?: ReportedPress;
    nowMs?: number;
}

interface AgentCallParams {
    capabilityId: string;
    tier?: string;
    channel: CallerChannel;
    input: unknown;
    purpose: string;
    /** Self-reported label for the audit log. Never affects the decision. */
    actorId?: string;
}

/** Why a unit's call failed, in wyco's own words. Any other error may quote private values. */
export class UnitCallError extends Error {
    constructor(
        readonly code: string,
        message: string,
    ) {
        super(message);
    }
}

/** A unit's call did run, and it says so: whoever thinks that an action failed may repeat it. */
export class HeldAnswerError extends UnitCallError {
    constructor(capabilityId: string) {
        super("ANSWER_HELD", `"${capabilityId}" did run, but wyco held back its answer. The Trusted Shell says why.`);
    }
}

/** Who makes a call and what for, as the history has it. */
type CallEntry = Omit<RecordDecisionInput, "outcome">;

/** A call, with all that decides on it. The same for every caller, so that one procedure can judge it. */
interface Call {
    entry: CallEntry;
    /** What the caller may receive. */
    use: Pick<
        CapabilityUse,
        "id" | "shape" | "labels" | "tier" | "shows" | "output_schema" | "max_calls_per_minute"
    >;
    invoker?: CapabilityInvoker;
    /** The session that makes it. An agent has none. */
    caller?: Caller;
    input: unknown;
    checkInput: () => ValidationResult;
    /** Throws if the source's answer has to be held back. */
    checkAnswer?: (raw: unknown) => void;
    /** What it can do in the end. */
    reach: Askable;
    /** The labels of everything that the caller can read. */
    holds: ReadonlySet<CapabilityLabel>;
    /** What it changes, if only one app at a time may do that. */
    device?: DeviceControl;
    /** What the user pressed just before. */
    press: Press | null;
    /** What the author of the unit wants to be asked. */
    wanted?: ConfirmationMode;
    /** What the user doesn't want to be asked about. */
    unasked: readonly AskReason[];
    /** Whether the user has allowed exactly this call. True only once. */
    isAllowed: (required: ConfirmationMode) => boolean;
    nowMs?: number;
}

interface AgentCall extends Call {
    channel: CallerChannel;
    purpose: string;
    actorId: string;
    /** The user looks at the result before the agent gets it. */
    isHeld: boolean;
    /**
     * It can read private data, with code that an agent wrote. That could tell the agent something by
     * failing, or by taking longer. So the agent hears nothing of how it went, unless the user agrees.
     */
    isSecretive: boolean;
}

type CallError = { status: "error"; code: string; message: string };
type CallRefusal = CallError | { status: "rate_limited"; retry_after_ms: number; code: string; message: string };
type StartedCall = { status: "ok"; signal$: Observable<Signal<unknown>> };

type AgentCallOutcome =
    | { ok: true; signal: Signal<unknown> }
    /** `shellError` is for the user only. */
    | { ok: false; error: CallError; shellError: string };

export type UnitCallResult =
    | StartedCall
    | { status: "awaiting_approval"; required_confirmation: ConfirmationMode; request_id?: string }
    | CallRefusal;

/** The caller was replaced by an update, or closed. A view that is still current may ask again. */
export const SESSION_ENDED = {
    status: "error",
    code: "SESSION_ENDED",
    message: "This version of the unit is no longer in use",
} as const;

const NOT_IN_CONTROL = "NOT_IN_CONTROL";

function whyNotInControl({ use, caller }: Call, { name, locked }: DeviceControl): string {
    if (locked) {
        return `"${use.id}" was refused, because the user has locked ${name} for now`;
    }
    return caller
        ? `"${use.id}" was refused, because it isn't your turn to use ${name}. The user decides about that, so try again later`
        : `"${use.id}" was refused, because an app is using ${name}. Ask the user first`;
}

/** Why a unit isn't among those that can be called now, for an agent. */
function whyNotCallable(unitId: string, { active, slot }: CallingUnit): string {
    if (!active) {
        return `The user has to allow "${unitId}" first`;
    }
    if (active.manifest.runs === "screen") {
        return `"${unitId}" is a view. Open it with wyco.open_unit instead`;
    }
    return slot.pausedBy.length > 0
        ? `"${unitId}" is paused, because something it uses changed`
        : `"${unitId}" has no output, so there is nothing to call it for. Switch it on with wyco.switch_unit instead`;
}

/** What a call changes, and not only reads from. */
function deviceChangedBy(
    use: Pick<CapabilityUse, "shape">,
    device: DeviceControl | undefined,
): DeviceControl | undefined {
    return use.shape === "action" ? device : undefined;
}

function taintOf(labels: readonly CapabilityLabel[]): TaintLabel[] {
    return labels.filter((label): label is TaintLabel => label !== "external");
}

/** A unit, as far as its calls go by it. */
interface CallingUnit {
    readonly slot: SlotProvider;
    readonly active: RunnableRevision | null;
    readonly unasked: readonly AskReason[];
}

/** The units that make calls, as they are at that moment. */
export interface CallingUnits {
    getUnit(unitId: string): CallingUnit | undefined;
    mustGetUnit(unitId: string): CallingUnit;
    activeTrace(unitId: string, capabilityId?: string): RevisionTrace | undefined;
}

/**
 * Decides on every call, by a unit or an agent: whether it may run, whether the user has to be asked,
 * and what the caller gets of the answer. Nothing else runs a capability. It reads what units may do,
 * and never changes it.
 */
export class CallGate {
    readonly blocked = new BlockedCalls();
    private readonly rateLimiter = new SlidingWindowRateLimiter();
    /** Ending a session also withdraws the questions it was asking the user. */
    private readonly sessions = new SessionRegistry(({ id }) =>
        this.approvals.withdraw(({ sessionId }) => sessionId === id),
    );
    private readonly viewJsonEntries: ViewJsonEntry[] = [];
    private readonly viewJsonListeners = new Set<(entry: ViewJsonEntry) => void>();
    private shellErrors: ShellErrorEntry[] = [];

    constructor(
        private readonly units: CallingUnits,
        private readonly registry: CapabilityRegistry,
        private readonly approvals: ApprovalBroker,
        private readonly validator: SchemaValidator,
        private readonly audit: AuditLog,
        private readonly agents: AgentPermissions,
    ) {}

    /**
     * Issues a session for the active revision. Pass the key of the version that will use it, to be
     * refused if an update has replaced that one. A run for one call names its caller, and `agentStart`
     * says that an agent switched the program on.
     */
    openSession(unitId: string, key?: string, caller?: Caller, agentStart?: AgentStart): Session {
        const { slot } = this.units.mustGetUnit(unitId);
        const session = this.sessions.open(slot, key, caller);
        const manifest = slot.active?.manifest;
        // An agent's call can only change something if the user has just allowed it
        const start = session.answersAgent ? "allowed" : agentStart;
        if (start) {
            this.sessions.noteAgentStart(session.id, start);
        }
        this.audit.record({
            actor: "unit",
            actor_id: unitId,
            purpose: manifest?.purpose ?? "",
            action: "start",
            outcome: "granted",
            trace: this.units.activeTrace(unitId),
            ...(caller ? { details: { caller: caller.unitId } } : {}),
        });
        return session;
    }

    /** Who is calling, or null if the session has ended or never existed. */
    callerOf(sessionId: string): Caller | null {
        return this.sessions.find(sessionId);
    }

    endSession(sessionId: string): void {
        this.sessions.end(sessionId);
    }

    /** The user pressed something in a view that waits with `takeControl()`. No other call may come from that. */
    pressIn(sessionId: string, reported: ReportedPress): void {
        this.sessions.notePress(sessionId, reported);
        const caller = this.callerOf(sessionId);
        const press = caller?.press;
        if (caller && press) {
            this.registry.devices().forEach((device) => device.press(caller, press));
        }
    }

    /**
     * Checks a unit's call, whatever its shape, and returns its values. A read starts when
     * subscribed to, and stops when the subscriber leaves or the caller's session ends.
     */
    callAsUnit(params: UnitCallParams): UnitCallResult {
        const { capabilityId, input, confirmationId, nowMs } = params;
        if (params.press !== undefined) {
            this.sessions.notePress(params.sessionId, params.press);
        }
        const caller = this.callerOf(params.sessionId);
        const unit = caller && this.units.getUnit(caller.unitId);
        if (!caller || !unit?.active) {
            return SESSION_ENDED;
        }

        const { unitId } = caller;
        const { active, slot } = unit;
        const { manifest } = active;
        const program = startedBy(capabilityId);
        const usedId = program ?? capabilityId;
        const reg = this.registry.get(usedId);
        const use = accessInForce(active, this.registry).get(usedId);
        const origin = originOf(caller);
        const press = origin.press && Date.now() - origin.press.at < PRESS_COUNTS_MS ? origin.press : null;
        const verb = (use ?? reg?.descriptor)?.shape === "stream" ? "stream" : "invoke";
        const entry: CallEntry = {
            actor: "unit",
            actor_id: unitId,
            purpose: manifest.purpose,
            action: program ? capabilityId : `${verb}:${capabilityId}`,
            trace: this.units.activeTrace(unitId, usedId),
            details: origin === caller ? {} : { caller: origin.unitId },
        };
        const controlled = use ? undefined : this.controlledDevice(active.submitted, capabilityId);
        if (controlled) {
            const canChange = this.controlledDevice(active, capabilityId) !== undefined;
            // It has nothing to change the device with, so it never gets it
            const never$ = concat(of(this.controlSignal(capabilityId, false)), NEVER).pipe(takeUntil(aborted(caller.ended)));
            const signal$ = canChange ? this.followControl(controlled, capabilityId, caller, press) : never$;
            return { status: "ok", signal$ };
        }
        if (!use || (program && !use.start)) {
            const message = `"${unitId}" is not allowed to ${program ? "start" : "use"} "${usedId}"`;
            return this.refuse(entry, "not_granted", "FORBIDDEN_CAPABILITY", message);
        }
        if (!reg) {
            const message = `Capability "${usedId}" is not registered`;
            return this.refuse(entry, "not_registered", "CAPABILITY_NOT_FOUND", message);
        }
        // One that the unit has to start on purpose is only read by any other call
        const onlyReads = use.start !== undefined && !program;

        // The session is part of it, so an update cannot use what the user confirmed for another
        const bindingFor = (required: ConfirmationMode) =>
            JSON.stringify([caller.id, capabilityId, use.tier, required, input ?? null]);
        const started = this.start({
            entry,
            use,
            invoker: onlyReads ? reg.program?.read : reg.invoker,
            caller,
            input,
            // What the source accepts now can differ from what was approved, and has to fit both
            checkInput: () => {
                const { user, unit: own } = use.input_limits;
                const approved = this.validator.validateInput(use.input_schema, input, user, own);
                return approved.ok ? this.validator.validate(reg.descriptor.input_schema, input) : approved;
            },
            checkAnswer: (raw) => this.checkAnswer(slot, use, raw),
            // What a unit does in a run for this one is asked about there, and nothing asks twice
            reach: use,
            holds: this.heldBy(caller),
            device: deviceChangedBy(use, reg.device),
            press,
            wanted: manifest.uses[usedId]?.confirm,
            // What a run does for a unit is listed with that one, and so the user decides about it there
            unasked: this.units.getUnit(origin.unitId)!.unasked,
            isAllowed: (required) => this.approvals.consumeUnitConfirmation(confirmationId, bindingFor(required)),
            nowMs,
        });

        if (started.status === "ok" && use.shape !== "action") {
            const signal$ = started.signal$.pipe(takeUntil(aborted(caller.ended)));
            // One that runs only for this call is a part of the caller anyway
            const runsProgram = reg.program && !onlyReads;
            return { status: "ok", signal$: runsProgram ? this.whileUsing(usedId, origin, press, signal$) : signal$ };
        }
        if (started.status !== "ask") {
            return started;
        }

        const { required } = started;
        const result = { status: "awaiting_approval" as const, required_confirmation: required };
        // They can only be asked in an open view: for its own calls, and for those of the runs it started
        if (origin.runs !== "screen") {
            this.record(entry, "denied", { reason: "nobody_to_ask" });
            this.blocked.add(origin, capabilityId);
            return result;
        }
        const request_id = this.approvals.create({
            kind: "unit_call",
            status: "awaiting_confirmation",
            required,
            target: usedId,
            tierId: use.tier,
            labels: use.labels,
            actorId: unitId,
            purpose: manifest.purpose,
            input,
            binding: bindingFor(required),
            sessionId: caller.id,
            viewId: origin.unitId,
            trace: entry.trace,
        });
        return { ...result, request_id };
    }

    /** `callAsUnit` for a caller that wants one value. `left` aborts when it stops waiting for it. */
    async invokeAsUnit({
        left = new AbortController().signal,
        ...params
    }: UnitCallParams & { left?: AbortSignal }): Promise<GateInvokeResult> {
        const call = this.callAsUnit(params);
        if (call.status !== "ok") {
            return call;
        }

        const signal$ = call.signal$.pipe(takeUntil(aborted(left)));
        let signal: Signal<unknown> | null;
        try {
            signal = await firstValueFrom(signal$, { defaultValue: null });
        } catch (err) {
            if (err instanceof UnitCallError) {
                return { status: "error", code: err.code, message: err.message };
            }
            throw err;
        }
        if (signal) {
            return { status: "ok", signal };
        }
        if (left.aborted) {
            return { status: "error", code: "CANCELLED", message: "Nobody waits for this call" };
        }
        if (!this.callerOf(params.sessionId)) {
            return SESSION_ENDED;
        }
        throw new Error(`"${params.capabilityId}" ended without a value`);
    }

    /**
     * A call by an agent, which gets one value. It never depends on what the agent did before. If the
     * user has to decide first, the answer has a `request_id` to collect the result with.
     */
    async invokeAsAgent(params: AgentCallParams): Promise<GateInvokeResult> {
        const call = this.agentCall(params, () => false);
        if ("status" in call) {
            return call;
        }

        const { channel, isHeld, isSecretive } = call;
        if (isHeld) {
            // Before it runs, because its result will need a place
            this.approvals.assertCapacity();
        }
        const started = this.start(call);
        if (started.status === "ask") {
            return this.waitForUser(call, "awaiting_confirmation", started.required);
        }
        if (started.status !== "ok") {
            return started;
        }

        const outcome = this.outcomeOf(call, started.signal$);
        if (!isSecretive) {
            const known = await outcome;
            if (!known.ok) {
                return known.error;
            }
            if (!isHeld) {
                // `view_only` results go to the shell; the caller never receives them
                return { status: "ok", channel, ...(channel === "agent" ? { signal: known.signal } : {}) };
            }
        } else if (!isHeld) {
            return { status: "ok", channel };
        }
        const waiting = this.waitForUser(call, "running", "none");
        void outcome.then((known) => this.settle(waiting.request_id, call, known));
        return { ...waiting, required_confirmation: "per_invocation" };
    }

    /** Runs a call of an agent that the user allowed, and holds the result if they have to release that too. */
    async runAllowed(req: DecidedRequest): Promise<{ status: ApprovalStatus }> {
        const { id, target, tierId, channel = "agent", input, purpose, actorId } = req;
        const params = { capabilityId: target, tier: tierId, channel, input, purpose, actorId };
        const call = this.agentCall(params, () => true);
        const started = "status" in call ? call : this.start(call);
        if ("status" in call || started.status !== "ok") {
            this.approvals.fail(id, "message" in started ? started.message : "It would ask again");
            return { status: "failed" };
        }

        const outcome = this.outcomeOf(call, started.signal$);
        if (call.isSecretive && !call.isHeld) {
            this.approvals.complete(id, "released");
            return { status: "released" };
        }
        return { status: this.settle(id, call, await outcome) };
    }

    /** Whether a unit may send a value to those that follow it. */
    checkOutput(unitId: string, value: unknown): ValidationResult {
        const manifest = this.units.getUnit(unitId)?.active?.manifest;
        if (!manifest?.output) {
            // Then nobody can follow it either
            return { ok: true, errors: [] };
        }

        const checked = this.validator.validateOutput(manifest.output.schema, value);
        if (!checked.ok) {
            this.audit.record({
                actor: "unit",
                actor_id: unitId,
                purpose: manifest.purpose,
                action: "emit",
                outcome: "denied",
                trace: this.units.activeTrace(unitId),
                details: { reason: "invalid_output", error_count: checked.errors.length },
            });
        }
        return checked;
    }

    /** Why calls by agents failed, and which answers were held back from units. Trusted Shell only. */
    listShellErrors(): ShellErrorEntry[] {
        return this.shellErrors.map((e) => ({ ...e }));
    }

    /** Drops what the shell shows about a removed unit. Another one may get the ID later. */
    forgetErrorsOf(unitId: string): void {
        this.shellErrors = this.shellErrors.filter(({ unit_id: id }) => id !== unitId);
    }

    listViewJson(): ViewJsonEntry[] {
        return this.viewJsonEntries.map((e) => structuredClone(e));
    }

    onViewJson(listener: (entry: ViewJsonEntry) => void): () => void {
        this.viewJsonListeners.add(listener);
        return () => {
            this.viewJsonListeners.delete(listener);
        };
    }

    /** What an agent wants to call, or why it can't. Agents have rules of their own only for this. */
    private agentCall(params: AgentCallParams, isAllowed: Call["isAllowed"]): AgentCall | CallError {
        const { capabilityId, channel, input, purpose, actorId = "agent" } = params;
        const error = (code: string, message: string): CallError => ({ status: "error", code, message });
        const reg = this.registry.get(capabilityId);
        const unit = this.units.getUnit(capabilityId);
        if (!reg) {
            return unit
                ? error("UNIT_NOT_CALLABLE", whyNotCallable(capabilityId, unit))
                : error("CAPABILITY_NOT_FOUND", `Capability "${capabilityId}" is not registered`);
        }

        const { descriptor, isDeniedToAgents, inputConstraints, device, onlyForUnits, program } = reg;
        const tier = params.tier ?? onlyTier(descriptor);
        if (tier === undefined) {
            return error("INVALID_TIER", askForTier(descriptor));
        }
        if (!Object.hasOwn(descriptor.tiers, tier)) {
            return error("INVALID_TIER", `Capability "${capabilityId}" has no tier "${tier}"`);
        }

        const isUnit = descriptor.server_id === UNITS;
        const entry: CallEntry = {
            actor: "agent",
            actor_id: actorId,
            purpose,
            action: `invoke:${capabilityId}`,
            ...(isUnit ? { trace: this.units.activeTrace(capabilityId) } : {}),
            details: { tier, channel },
        };
        const refuse = (code: string, message: string) => this.refuse(entry, code, code, message);
        if (onlyForUnits) {
            return refuse("ONLY_FOR_UNITS", `Only a unit can use "${capabilityId}", from its code`);
        }
        if (isDeniedToAgents) {
            return refuse("ACCESS_DENIED", "The user has not made this capability available to agents");
        }
        // An agent starts such a program with a switch of its own, and only reads it here
        const onlyReads = program?.canChange ?? false;
        const runs = isUnit && !onlyReads;
        const action = runs ? this.agents.run(capabilityId, unit!.active!) : this.agents.capability(capabilityId)!;
        const { reach, reasons } = action;
        const { rule } = this.agents.of(action);
        if (channel === "view_only" && reach.asks_when !== undefined) {
            return refuse("VIEW_ONLY_READS", "view_only is only for capabilities that read");
        }
        const asking = runs && this.asksDuringRun(unit!);
        if (asking) {
            const message = `"${capabilityId}" asks the user before it calls "${asking}", which needs an open view. Open one that uses it instead`;
            return refuse("UNIT_ASKS", message);
        }

        if (rule === "block") {
            return refuse("ACCESS_DENIED", `The user keeps agents from using "${capabilityId}"`);
        }
        const isPrivate = descriptor.labels.includes("sensitive");
        const isHeld = channel === "agent" && isPrivate;
        // It would ask, but the user let agents do it, so there is a limit
        const isWaived = rule === "allow" && reasons.length > 0;
        return {
            entry: isHeld ? { ...entry, details: { ...entry.details, held: true } } : entry,
            use: {
                ...descriptor,
                tier,
                shows: descriptor.tiers[tier],
                max_calls_per_minute: isWaived ? MAX_UNASKED_PER_MINUTE : undefined,
            },
            invoker: onlyReads ? program?.read && whileRunning(capabilityId, program.read) : reg.invoker,
            input,
            checkInput: () => this.validator.validateInput(descriptor.input_schema, input, inputConstraints),
            reach,
            holds: AGENT_HOLDS,
            device: deviceChangedBy(descriptor, device),
            press: null,
            wanted: rule === "ask" ? "per_invocation" : undefined,
            unasked: isWaived ? reasons : [],
            isAllowed,
            channel,
            purpose,
            actorId,
            isHeld,
            isSecretive: isUnit && isPrivate,
        };
    }

    /** What a unit asks about before it calls it, if anything. Without a view, nobody is there to answer. */
    private asksDuringRun({ active, unasked }: CallingUnit): string | undefined {
        const calls = callsOf(active!, this.registry, onlyPerCall((id) => this.units.getUnit(id)?.active ?? undefined));
        return calls.find(({ reasons }) => reasons.some((reason) => !unasked.includes(reason)))?.use.id;
    }

    /**
     * Everything that a call must pass before it runs, whoever makes it. Records the decision here,
     * before the call: one that then fails may still have had effects.
     */
    private start(call: Call): StartedCall | CallRefusal | { status: "ask"; required: ConfirmationMode } {
        const { entry, use, invoker, unasked, wanted } = call;
        if (!invoker) {
            const message = `Capability "${use.id}" has no runtime invoker attached`;
            return this.refuse(entry, "no_invoker", "NO_INVOKER", message);
        }
        const { ok, errors } = call.checkInput();
        if (!ok) {
            // The errors can quote the input, so only the caller gets them
            return this.refuse(entry, "invalid_input", "INVALID_INPUT", errors.join("; "));
        }

        const reasons = reasonsToAsk(call.reach, call.holds, wanted);
        const asked = reasons.filter((reason) => !unasked.includes(reason));
        const required = confirmationMode(asked, wanted);
        if (required !== "none" && !call.isAllowed(required)) {
            return { status: "ask", required };
        }

        // After the question, so that asking doesn't use any of it up
        if (use.max_calls_per_minute !== undefined) {
            const { allowed, retryAfterMs } = this.rateLimiter.checkAndConsume(
                `${entry.actor === "unit" ? entry.actor_id : "agents"}:${entry.trace?.installation_id}:${use.id}`,
                use.max_calls_per_minute,
                call.nowMs,
            );
            if (!allowed) {
                this.record(entry, "denied", { reason: "rate_limited", retry_after_ms: retryAfterMs });
                const message = `Rate limit exceeded for "${use.id}"`;
                return { status: "rate_limited", retry_after_ms: retryAfterMs, code: "RATE_LIMITED", message };
            }
        }

        // Allowing a call is as good as pressing something. Last, because it can take the device from an app
        const press = required === "none" ? call.press : pressNow();
        if (call.device && !call.device.admit(call.caller && originOf(call.caller), press)) {
            return this.refuse(entry, "not_in_control", NOT_IN_CONTROL, whyNotInControl(call, call.device));
        }

        const skipped = reasons.filter((reason) => !asked.includes(reason));
        this.record(entry, "granted", { tier: use.tier, ...(skipped.length > 0 ? { unasked: skipped } : {}) });
        return { status: "ok", signal$: this.run(invoker, call) };
    }

    /** What this unit can change, if `id` is a call about control of that. */
    private controlledDevice(unit: RecordedUnit, id: string): DeviceControl | undefined {
        const device = this.registry
            .devices()
            .find(({ source }) => [inControlId(source), takeControlId(source)].includes(id));
        const uses = [...accessInForce(unit, this.registry).values()];
        return uses.some((use) => deviceChangedBy(use, this.registry.get(use.id)?.device) === device) ? device : undefined;
    }

    /** What `inControl()` and `takeControl()` send in the code of a unit. */
    private followControl(
        device: DeviceControl,
        id: string,
        caller: Caller,
        press: Press | null,
    ): Observable<Signal<unknown>> {
        const origin = originOf(caller);
        const isInControl$ = takesControl(id) ? device.takeControl$(origin, press) : device.inControl$(origin);
        return isInControl$.pipe(
            map((value) => this.controlSignal(id, value)),
            takeUntil(aborted(caller.ended)),
        );
    }

    private controlSignal(id: string, value: boolean): Signal<boolean> {
        return { value, sources: [{ capability_id: id, disclosure_tier_id: "full", labels: [] }], timestamp: Date.now() };
    }

    /** Lets the program that all share change what its user is in control of, for as long as that one follows it. */
    private whileUsing<T>(programId: string, by: Caller, press: Press | null, values$: Observable<T>): Observable<T> {
        const review = () => this.registry.devices().forEach((device) => device.review());
        return defer(() => {
            const leave = this.sessions.follow(programId, by, press);
            review();
            return values$.pipe(
                finalize(() => {
                    leave();
                    review();
                }),
            );
        });
    }

    private record(entry: CallEntry, outcome: "granted" | "denied", details: Record<string, unknown>): void {
        this.audit.record({ ...entry, outcome, details: { ...entry.details, ...details } });
    }

    private refuse(entry: CallEntry, reason: string, code: string, message: string): CallError {
        this.record(entry, "denied", { reason });
        return { status: "error", code, message };
    }

    /** What a caller can read, and what those that it runs for can: its input could be made from that. */
    private heldBy({ unitId, caller }: Caller): Set<CapabilityLabel> {
        const active = this.units.getUnit(unitId)?.active;
        const own = active ? readableBy(accessInForce(active, this.registry).values()) : [];
        return new Set([...own, ...(caller ? this.heldBy(caller) : [])]);
    }

    /**
     * Throws if a source answers in another form than the unit was approved with. It looks at the answer
     * before the tier cuts it: an error text in place of a list would be cut to an empty object.
     */
    private checkAnswer(
        slot: SlotProvider,
        use: CapabilityUse,
        raw: unknown,
    ): void {
        const { id, shows, output_schema: approved } = use;
        // Then nothing of the answer itself is passed on
        if (returnsNothing(use) || ("reduce" in shows && shows.reduce !== "full")) {
            return;
        }

        const found = misfit(raw, approved);
        if (!found) {
            return;
        }
        // The user may have removed the unit since, and another one may have its ID by now
        if (this.units.getUnit(slot.unitId)?.slot === slot) {
            const message = `did run, but its answer was held back. It isn't in the form you approved: answer${found}`;
            this.addShellError({ unit_id: slot.unitId, capability_id: id, message });
        }
        throw new HeldAnswerError(id);
    }

    /**
     * The only place that runs a capability. Reduces each value to what the tier may disclose, and
     * adds where it came from.
     */
    private run(
        invoker: CapabilityInvoker,
        { use, input, caller, device, checkAnswer }: Call,
    ): Observable<Signal<unknown>> {
        const sources = this.sourcesOf(use);
        const raw$ = defer(() => invoker(input, caller));
        const signal$ = (device ? defer(() => device.ready()).pipe(switchMap(() => raw$)) : raw$).pipe(
            tap((raw) => {
                checkAnswer?.(raw);
                device?.responded();
            }),
            map((raw) => ({
                value: returnsNothing(use) ? null : projectValue(raw, use.shows),
                sources,
                timestamp: Date.now(),
            })),
        );
        return use.shape === "action" ? onceToTheEnd(signal$) : signal$;
    }

    /** Where values come from. Those of a unit come from all that it can read itself. */
    private sourcesOf({ id, tier, labels }: Pick<CapabilityUse, "id" | "tier" | "labels">): SignalSource[] {
        const unit = this.units.getUnit(id)?.active;
        const read = unit
            ? [...accessInForce(unit, this.registry).values()].flatMap((use) => this.sourcesOf(use))
            : [];
        return read.length > 0
            ? read
            : [{ capability_id: id, disclosure_tier_id: tier, labels: taintOf(labels) }];
    }

    /** Lets a call of an agent wait for the user, or for its result that the user has to release. */
    private waitForUser(
        { use, reach, channel, actorId, purpose, input, entry }: AgentCall,
        status: "awaiting_confirmation" | "running",
        required: ConfirmationMode,
    ) {
        const request_id = this.approvals.create({
            kind: "agent_call",
            status,
            required,
            target: use.id,
            tierId: use.tier,
            channel,
            labels: reach.labels,
            actorId,
            purpose,
            input,
            trace: entry.trace,
        });
        return { status: "awaiting_approval" as const, required_confirmation: required, request_id, channel };
    }

    /** What becomes of a request once its call has run. */
    private settle(requestId: string, call: AgentCall, outcome: AgentCallOutcome): ApprovalStatus {
        if (!outcome.ok && !call.isSecretive) {
            this.approvals.fail(requestId, outcome.shellError);
            return "failed";
        }

        const signal = outcome.ok
            ? outcome.signal
            : { value: { error: outcome.error.message }, sources: this.sourcesOf(call.use), timestamp: Date.now() };
        const status = call.isHeld ? "awaiting_release" : "released";
        this.approvals.complete(requestId, status, call.channel === "agent" ? signal : undefined);
        return status;
    }

    /** The one value that an agent gets from a call, or that the shell shows in its place. */
    private async outcomeOf(
        { use, isHeld, channel, purpose, actorId }: AgentCall,
        signal$: Observable<Signal<unknown>>,
    ): Promise<AgentCallOutcome> {
        let signal: Signal<unknown>;
        try {
            const value$ = use.shape === "action" ? signal$ : signal$.pipe(latestWithin(AGENT_PATIENCE_MS));
            signal = await firstValueFrom(value$.pipe(throwIfEmpty(() => new Error("It ended without a value"))));
            if (isHeld && Buffer.byteLength(JSON.stringify(signal)) > MAX_RELEASE_BYTES) {
                throw new Error(
                    `Result is larger than ${MAX_RELEASE_BYTES / 1024} KB and cannot be previewed; use a narrower tier`,
                );
            }
        } catch (err) {
            const shellError = err instanceof Error ? err.message : String(err);
            this.addShellError({ capability_id: use.id, message: shellError });
            const { code, message } = err instanceof UnitCallError ? err : GENERIC_CALL_FAILURE;
            return { ok: false, error: { status: "error", code, message }, shellError };
        }

        if (channel === "view_only") {
            this.showInShell({
                id: `vj_${crypto.randomUUID()}`,
                session_id: actorId,
                capability_id: use.id,
                purpose,
                signal,
                at: Date.now(),
            });
        }
        return { ok: true, signal };
    }

    private showInShell(entry: ViewJsonEntry): void {
        this.viewJsonEntries.push(entry);
        if (this.viewJsonEntries.length > 100) {
            this.viewJsonEntries.shift();
        }
        for (const cb of this.viewJsonListeners) {
            cb(structuredClone(entry));
        }
    }

    private addShellError(entry: Omit<ShellErrorEntry, "at">): void {
        // A unit may call again and again, which would push out everything else
        const others = this.shellErrors.filter(({ at: _, ...other }) => !isDeepStrictEqual(other, entry));
        this.shellErrors = [...others, { ...entry, at: Date.now() }].slice(-50);
    }
}

/** Emits when the signal aborts, or at once if it already has. */
function aborted(signal: AbortSignal): Observable<unknown> {
    return defer(() => (signal.aborted ? of(null) : fromEvent(signal, "abort")));
}

/** For an agent, which needs to hear why there is no value. */
function whileRunning(unitId: string, read: () => Observable<unknown>): CapabilityInvoker {
    const message = `"${unitId}" isn't running. It can change something, so only wyco.switch_unit starts it`;
    return () =>
        read().pipe(
            tap((value) => {
                if (value === null) {
                    throw new UnitCallError("NOT_RUNNING", message);
                }
            }),
        );
}

/** One that follows a unit first gets all that it kept, oldest first, and only the latest still holds. */
function latestWithin<T>(ms: number): (values$: Observable<T>) => Observable<T> {
    const giveUp = () => new UnitCallError("NOTHING_SENT", `It sent nothing within ${ms / 1000} seconds`);
    return (values$) => values$.pipe(auditTime(0), timeout({ first: ms, with: () => throwError(giveUp) }));
}

/**
 * Runs an action once, however many subscribe, and to its end even if they all leave. Cut off
 * halfway, nobody would know what it had done.
 */
function onceToTheEnd<T>(action$: Observable<T>): Observable<T> {
    return action$.pipe(
        share({
            connector: () => new ReplaySubject<T>(),
            resetOnComplete: false,
            resetOnError: false,
            resetOnRefCountZero: false,
        }),
    );
}
