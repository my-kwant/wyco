import crypto from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
    isAction,
    type ApprovalStatus,
    type AskReason,
    type CallerChannel,
    type CapabilityLabel,
    type ConfirmationMode,
    type NotificationLevel,
    type RevisionTrace,
    type Signal,
    type SignalSource,
    type TaintLabel,
    type UnitManifest,
} from "@wyco/core";
import { confirmationMode } from "@wyco/core/shell";
import {
    defer,
    firstValueFrom,
    from,
    fromEvent,
    map,
    of,
    ReplaySubject,
    share,
    takeUntil,
    tap,
    throwIfEmpty,
    type Observable,
} from "rxjs";
import { originOf, type Caller, type Session } from "../units/caller.js";
import { SessionRegistry } from "../units/sessions.js";
import type { RunnableRevision, SlotProvider } from "../units/slots.js";
import {
    UNITS,
    type CapabilityInvoker,
    type CapabilityRegistry,
    type RegisteredCapability,
} from "../sources/registry.js";
import { accessInForce, readableBy } from "./access.js";
import type { ApprovalBroker, DecidedRequest } from "./approvals.js";
import type { AuditLog } from "./audit.js";
import { agentCallPolicy, reasonsToAsk } from "./difc.js";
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

/** Raised instead of upstream errors, whose text may contain private values. */
const GENERIC_CALL_FAILURE = {
    status: "error",
    code: "CALL_FAILED",
    message: "The capability call failed. Details are available to the user in the Trusted Shell.",
} as const;

interface UnitCallParams {
    sessionId: string;
    capabilityId: string;
    input: unknown;
    /** Id of a confirmation the user already approved for this exact call. */
    confirmationId?: string;
    nowMs?: number;
}

interface AuthorizedUnitCall {
    caller: Caller;
    use: CapabilityUse;
    invoker: CapabilityInvoker;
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

/** What a caller may receive of a capability. */
type Disclosed = Pick<CapabilityUse, "id" | "shape" | "labels" | "tier" | "shows">;

export type UnitCallRefusal =
    | { status: "awaiting_approval"; required_confirmation: ConfirmationMode; request_id?: string }
    | { status: "rate_limited"; retry_after_ms: number; code: string; message: string }
    | { status: "error"; code: string; message: string };

export type UnitCallResult = { status: "ok"; signal$: Observable<Signal<unknown>> } | UnitCallRefusal;

/** The caller was replaced by an update, or closed. A view that is still current may ask again. */
const SESSION_ENDED = {
    status: "error",
    code: "SESSION_ENDED",
    message: "This version of the unit is no longer in use",
} as const;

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
        private readonly notifyRateLimitPerMinute = 30,
    ) {}

    /**
     * Issues a session for the active revision. Pass the key of the version that will use it, to be
     * refused if an update has replaced that one. A run for one call names its caller.
     */
    openSession(unitId: string, key?: string, caller?: Caller): Session {
        const { slot } = this.units.mustGetUnit(unitId);
        const session = this.sessions.open(slot, key, caller);
        this.audit.record({
            actor: "unit",
            actor_id: unitId,
            purpose: slot.active?.manifest.purpose ?? "",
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

    /**
     * Checks a unit's call, whatever its shape, and returns its values. A read starts when
     * subscribed to, and stops when the subscriber leaves or the caller's session ends.
     */
    callAsUnit(params: UnitCallParams): UnitCallResult {
        const authorized = this.authorizeUnitCall(params);
        if (!authorized.ok) {
            return authorized.refusal;
        }

        const { caller, use, invoker } = authorized.call;
        const { slot } = this.units.mustGetUnit(caller.unitId);
        const answer = (input: unknown) =>
            from(invoker(input, caller)).pipe(tap((raw) => this.checkAnswer(slot, use, raw)));
        const signal$ = this.run(answer, use, params.input);
        if (isAction(use)) {
            return { status: "ok", signal$: onceToTheEnd(signal$) };
        }
        return { status: "ok", signal$: signal$.pipe(takeUntil(aborted(caller.ended))) };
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
     * Direct agent call. The decision depends only on the capability, tier, channel and the
     * user's settings (design §4). Calls needing a decision return a `request_id` to collect.
     */
    async invokeAsAgent(params: {
        capabilityId: string;
        tier?: string;
        channel: CallerChannel;
        input: unknown;
        purpose: string;
        /** Self-reported label for the audit log. Never affects the decision. */
        actorId?: string;
    }): Promise<GateInvokeResult> {
        const reg = this.registry.get(params.capabilityId);
        if (!reg) {
            return {
                status: "error",
                code: "CAPABILITY_NOT_FOUND",
                message: `Capability "${params.capabilityId}" is not registered`,
            };
        }

        const tierId = params.tier ?? onlyTier(reg.descriptor);
        if (tierId === undefined) {
            return { status: "error", code: "INVALID_TIER", message: askForTier(reg.descriptor) };
        }
        if (!Object.hasOwn(reg.descriptor.tiers, tierId)) {
            return {
                status: "error",
                code: "INVALID_TIER",
                message: `Capability "${params.capabilityId}" has no tier "${tierId}"`,
            };
        }

        if (reg.descriptor.server_id === UNITS) {
            const message = "Agents can't call units yet. Call the capabilities that it uses instead";
            return { status: "error", code: "UNIT_NOT_CALLABLE", message };
        }

        const actorId = params.actorId ?? "agent";
        const policy = agentCallPolicy(reg.descriptor, tierId, params.channel, reg.agentAccess);
        if (!policy.allowed) {
            this.audit.record({
                actor: "agent",
                actor_id: actorId,
                purpose: params.purpose,
                action: `invoke:${params.capabilityId}`,
                outcome: "denied",
                details: { tier: tierId, channel: params.channel, reason: policy.code },
            });
            return { status: "error", code: policy.code, message: policy.message };
        }

        const inputCheck = this.validator.validateInput(
            reg.descriptor.input_schema,
            params.input,
            reg.inputConstraints,
        );
        if (!inputCheck.ok) {
            return {
                status: "error",
                code: "INVALID_INPUT",
                message: inputCheck.errors.join("; "),
            };
        }

        const request = {
            kind: "agent_call" as const,
            target: params.capabilityId,
            tierId,
            channel: params.channel,
            labels: reg.descriptor.labels,
            actorId,
            purpose: params.purpose,
            input: params.input,
        };
        const call = { ...params, tierId, actorId };

        if (policy.confirm !== "none") {
            return {
                status: "awaiting_approval",
                required_confirmation: policy.confirm,
                request_id: this.approvals.create({
                    ...request,
                    status: "awaiting_confirmation",
                    required: policy.confirm,
                }),
                channel: params.channel,
            };
        }

        if (policy.release) {
            this.approvals.assertCapacity();
        }
        const result = await this.runAgentCall(reg, call, policy.release);
        if (!result.ok) {
            return { ...GENERIC_CALL_FAILURE };
        }

        if (policy.release) {
            return {
                status: "awaiting_approval",
                required_confirmation: "per_invocation",
                request_id: this.approvals.create({
                    ...request,
                    status: "awaiting_release",
                    required: "none",
                    payload: result.signal,
                }),
                channel: params.channel,
            };
        }
        return {
            status: "ok",
            channel: params.channel,
            // `view_only` results go to the shell; the caller never receives them
            ...(params.channel === "agent" ? { signal: result.signal } : {}),
        };
    }

    /** Runs a call of an agent that the user allowed, and holds the result if they have to release that too. */
    async runAllowed(req: DecidedRequest): Promise<{ status: ApprovalStatus }> {
        const reg = this.registry.get(req.target);
        const tierId = req.tierId ?? "full";
        const channel = req.channel ?? "agent";
        const policy = reg && agentCallPolicy(reg.descriptor, tierId, channel, reg.agentAccess);
        if (!reg || !policy?.allowed) {
            this.approvals.fail(req.id, "Capability is no longer available to agents");
            return { status: "failed" };
        }

        const result = await this.runAgentCall(
            reg,
            {
                capabilityId: req.target,
                tierId,
                channel,
                input: req.input,
                purpose: req.purpose,
                actorId: req.actorId,
            },
            policy.release,
        );
        if (!result.ok) {
            this.approvals.fail(req.id, result.error);
            return { status: "failed" };
        }
        const status = policy.release ? "awaiting_release" : "released";
        this.approvals.complete(req.id, status, channel === "agent" ? result.signal : undefined);
        return { status };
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

    /** Rate-limited local notification gate for `@wyco/core` `notify()`. */
    checkNotify(
        unitId: string,
        level: NotificationLevel,
        nowMs = Date.now(),
    ): { allowed: boolean; retryAfterMs: number } {
        const trace = this.units.activeTrace(unitId);
        const rl = this.rateLimiter.checkAndConsume(
            `notify:${unitId}:${trace?.installation_id}`,
            this.notifyRateLimitPerMinute,
            nowMs,
        );
        if (!rl.allowed) {
            this.audit.record({
                actor: "unit",
                actor_id: unitId,
                purpose: "local_notification",
                action: "notify",
                outcome: "denied",
                trace,
                details: { level, reason: "rate_limited" },
            });
        } else {
            this.audit.record({
                actor: "unit",
                actor_id: unitId,
                purpose: "local_notification",
                action: "notify",
                outcome: "granted",
                trace,
                details: { level },
            });
        }
        return { allowed: rl.allowed, retryAfterMs: rl.retryAfterMs };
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

    /**
     * Everything a unit's call must pass before it runs, whichever way it returns its result.
     * Records the decision here, before the call: a call that then fails may still have had effects.
     */
    private authorizeUnitCall(
        params: UnitCallParams,
    ): { ok: true; call: AuthorizedUnitCall } | { ok: false; refusal: UnitCallRefusal } {
        const caller = this.callerOf(params.sessionId);
        const unitRecord = caller && this.units.getUnit(caller.unitId);
        const active = unitRecord?.active;
        if (!caller || !active) {
            return { ok: false, refusal: SESSION_ENDED };
        }
        const { unitId } = caller;
        const { capabilityId } = params;
        const { manifest } = active;
        const reg = this.registry.get(capabilityId);
        const use = accessInForce(active, this.registry).get(capabilityId);
        const verb = (use ?? reg?.descriptor)?.shape === "stream" ? "stream" : "invoke";
        const origin = originOf(caller);

        const record = (outcome: "granted" | "denied", details: Record<string, unknown>) => {
            this.audit.record({
                actor: "unit",
                actor_id: unitId,
                purpose: manifest.purpose,
                action: `${verb}:${capabilityId}`,
                outcome,
                trace: this.units.activeTrace(unitId, capabilityId),
                details: origin === caller ? details : { ...details, caller: origin.unitId },
            });
        };
        const refuse = (reason: string, code: string, message: string) => {
            record("denied", { reason });
            return { ok: false as const, refusal: { status: "error" as const, code, message } };
        };

        if (!use) {
            return refuse(
                "not_granted",
                "FORBIDDEN_CAPABILITY",
                `"${unitId}" is not allowed to use "${capabilityId}"`,
            );
        }

        if (!reg) {
            return refuse(
                "not_registered",
                "CAPABILITY_NOT_FOUND",
                `Capability "${capabilityId}" is not registered`,
            );
        }
        if (!reg.invoker) {
            return refuse(
                "no_invoker",
                "NO_INVOKER",
                `Capability "${capabilityId}" has no runtime invoker attached`,
            );
        }

        // What the source accepts now can differ from what was approved, and has to fit both
        const { user, unit } = use.input_limits;
        const approvedCheck = this.validator.validateInput(use.input_schema, params.input, user, unit);
        const inputCheck = approvedCheck.ok
            ? this.validator.validate(reg.descriptor.input_schema, params.input)
            : approvedCheck;
        if (!inputCheck.ok) {
            // The errors can quote the input, so only the caller gets them
            return refuse("invalid_input", "INVALID_INPUT", inputCheck.errors.join("; "));
        }

        // Enforce unit-level DIFC & manifest confirmation rules before consuming rate-limit quota
        const wanted = manifest.uses[capabilityId]?.confirm;
        const reasons = reasonsToAsk(use, this.heldBy(caller), wanted);
        // What a run does for a unit is listed with that one, and so the user decides about it there
        const switchedOff = this.units.getUnit(origin.unitId)!.unasked;
        const asked = reasons.filter((reason) => !switchedOff.includes(reason));
        const required = confirmationMode(asked, wanted);
        const pending = this.requireUnitConfirmation(params, caller, manifest, use, required);
        if (pending) {
            if (!pending.request_id) {
                record("denied", { reason: "nobody_to_ask" });
            }
            return { ok: false, refusal: pending };
        }

        if (use.max_calls_per_minute !== undefined) {
            const rl = this.rateLimiter.checkAndConsume(
                `unit:${unitId}:${active.installation_id}:${capabilityId}`,
                use.max_calls_per_minute,
                params.nowMs,
            );
            if (!rl.allowed) {
                record("denied", { reason: "rate_limited", retry_after_ms: rl.retryAfterMs });
                return {
                    ok: false,
                    refusal: {
                        status: "rate_limited",
                        retry_after_ms: rl.retryAfterMs,
                        code: "RATE_LIMITED",
                        message: `Rate limit exceeded for "${capabilityId}"`,
                    },
                };
            }
        }

        const unasked = reasons.filter((reason) => !asked.includes(reason));
        record("granted", { tier: use.tier, ...(unasked.length > 0 ? { unasked } : {}) });
        return { ok: true, call: { caller, use, invoker: reg.invoker } };
    }

    /** What a caller can read, and what those that it runs for can: its input could be made from that. */
    private heldBy({ unitId, caller }: Caller): Set<CapabilityLabel> {
        const active = this.units.getUnit(unitId)?.active;
        const own = active ? readableBy(accessInForce(active, this.registry).values()) : [];
        return new Set([...own, ...(caller ? this.heldBy(caller) : [])]);
    }

    /**
     * Returns a pending result unless the user already confirmed this exact call. They can only be asked
     * in an open view: for its own calls, and for those of the runs that it started.
     */
    private requireUnitConfirmation(
        params: { capabilityId: string; input: unknown; confirmationId?: string },
        caller: Caller,
        manifest: UnitManifest,
        { tier: tierId, labels }: CapabilityUse,
        required: ConfirmationMode,
    ): {
        status: "awaiting_approval";
        required_confirmation: ConfirmationMode;
        request_id?: string;
    } | null {
        if (required === "none") {
            return null;
        }
        // The session is part of it, so an update cannot use what the user confirmed for another
        const binding = JSON.stringify([
            caller.id,
            params.capabilityId,
            tierId,
            required,
            params.input ?? null,
        ]);
        if (this.approvals.consumeUnitConfirmation(params.confirmationId, binding)) {
            return null;
        }

        const result = { status: "awaiting_approval" as const, required_confirmation: required };
        const view = originOf(caller);
        if (view.runs !== "screen") {
            return result;
        }
        return {
            ...result,
            request_id: this.approvals.create({
                kind: "unit_call",
                status: "awaiting_confirmation",
                required,
                target: params.capabilityId,
                tierId,
                labels,
                actorId: caller.unitId,
                purpose: manifest.purpose,
                input: params.input,
                binding,
                sessionId: caller.id,
                viewId: view.unitId,
                trace: this.units.activeTrace(caller.unitId, params.capabilityId),
            }),
        };
    }

    /**
     * Throws if a source answers in another form than the unit was approved with. It looks at the answer
     * before the tier cuts it: an error text in place of a list would be cut to an empty object.
     */
    private checkAnswer(
        slot: SlotProvider,
        { id, shape, shows, output_schema: approved }: CapabilityUse,
        raw: unknown,
    ): void {
        // Then nothing of the answer itself is passed on
        if (shape === "fire" || ("reduce" in shows && shows.reduce !== "full")) {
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
        { id, shape, labels, tier, shows }: Disclosed,
        input: unknown,
    ): Observable<Signal<unknown>> {
        const sources = this.sourcesOf({ id, tier, labels });
        return defer(() => invoker(input)).pipe(
            map((raw) => ({
                value: shape === "fire" ? null : projectValue(raw, shows),
                sources,
                timestamp: Date.now(),
            })),
        );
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

    /** Runs an agent call that policy or the user has cleared to run. */
    private async runAgentCall(
        reg: RegisteredCapability,
        call: {
            capabilityId: string;
            tierId: string;
            channel: CallerChannel;
            input: unknown;
            purpose: string;
            actorId: string;
        },
        held: boolean,
    ): Promise<{ ok: true; signal: Signal<unknown> } | { ok: false; error: string }> {
        const fail = (error: string) => {
            this.addShellError({ capability_id: call.capabilityId, message: error });
            return { ok: false as const, error };
        };

        if (!reg.invoker) {
            return fail("Capability has no runtime invoker attached");
        }

        // Before it runs: a call that then fails may still have had effects
        this.audit.record({
            actor: "agent",
            actor_id: call.actorId,
            purpose: call.purpose,
            action: `invoke:${call.capabilityId}`,
            outcome: "granted",
            details: { tier: call.tierId, channel: call.channel, ...(held ? { held: true } : {}) },
        });

        let signal: Signal<unknown>;
        try {
            const { descriptor, invoker } = reg;
            const shows = descriptor.tiers[call.tierId];
            const signal$ = this.run(invoker, { ...descriptor, tier: call.tierId, shows }, call.input);
            signal = await firstValueFrom(
                (isAction(descriptor) ? onceToTheEnd(signal$) : signal$).pipe(
                    throwIfEmpty(() => new Error("It ended without a value")),
                ),
            );
        } catch (err) {
            return fail(err instanceof Error ? err.message : String(err));
        }
        if (held && Buffer.byteLength(JSON.stringify(signal)) > MAX_RELEASE_BYTES) {
            return fail(
                `Result is larger than ${MAX_RELEASE_BYTES / 1024} KB and cannot be previewed; use a narrower tier`,
            );
        }

        if (call.channel === "view_only") {
            const entry: ViewJsonEntry = {
                id: `vj_${crypto.randomUUID()}`,
                session_id: call.actorId,
                capability_id: reg.descriptor.id,
                purpose: call.purpose,
                signal,
                at: Date.now(),
            };
            this.viewJsonEntries.push(entry);
            if (this.viewJsonEntries.length > 100) {
                this.viewJsonEntries.shift();
            }
            for (const cb of this.viewJsonListeners) {
                cb(structuredClone(entry));
            }
        }

        return { ok: true, signal };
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
