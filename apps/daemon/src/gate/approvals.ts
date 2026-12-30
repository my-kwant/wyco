import crypto from "node:crypto";
import type {
    ApprovalDecision,
    ApprovalKind,
    ApprovalRequest,
    ApprovalStage,
    ApprovalStatus,
    CallerChannel,
    CapabilityLabel,
    ConfirmationMode,
    RevisionTrace,
} from "@wyco/core";
import { Observable, asapScheduler, observeOn } from "rxjs";

const DEFAULT_REQUEST_TTL_MS = 10 * 60 * 1000;
const MAX_OPEN_REQUESTS = 50;

const OPEN_STATUSES: ReadonlySet<ApprovalStatus> = new Set([
    "awaiting_confirmation",
    "running",
    "awaiting_release",
    "released",
]);

export class ApprovalError extends Error {
    readonly code: "NOT_FOUND" | "CONFLICT" | "TYPED_CONFIRMATION_MISMATCH" | "TOO_MANY_PENDING";

    constructor(code: ApprovalError["code"], message: string) {
        super(message);
        this.name = "ApprovalError";
        this.code = code;
    }
}

interface StoredRequest {
    id: string;
    kind: ApprovalKind;
    status: ApprovalStatus;
    required: ConfirmationMode;
    target: string;
    tierId?: string;
    channel?: CallerChannel;
    labels: readonly CapabilityLabel[];
    actorId: string;
    purpose: string;
    /** Serialized once at creation, so the shell sees exactly what will run. */
    inputJson: string;
    /** Serialized once, so the released bytes are the previewed bytes. */
    payloadJson?: string;
    shellError?: string;
    /** For `unit_call`: identifies the one call a confirmation is good for. */
    binding?: string;
    /** For `unit_call`: the open view or the run that asked. */
    sessionId?: string;
    /** For `unit_call`: the open view that it is for. */
    viewId?: string;
    /** The version of the unit that asked, or whose input would change. */
    trace?: RevisionTrace;
    createdAt: number;
    expiresAt: number;
}

/** A request that the user has just answered. */
export type DecidedRequest = Readonly<
    Pick<
        StoredRequest,
        "id" | "kind" | "status" | "target" | "tierId" | "channel" | "actorId" | "purpose" | "trace"
    >
> & {
    input: unknown;
};

export interface CreateRequestInput {
    kind: ApprovalKind;
    status: "awaiting_confirmation" | "awaiting_release";
    required: ConfirmationMode;
    target: string;
    tierId?: string;
    channel?: CallerChannel;
    labels?: readonly CapabilityLabel[];
    actorId: string;
    purpose: string;
    input: unknown;
    payload?: unknown;
    binding?: string;
    sessionId?: string;
    viewId?: string;
    trace?: RevisionTrace;
}

/**
 * Holds pending user decisions in memory only. Requests are unguessable, expire, and are
 * lost on daemon restart. Only the Trusted Shell role may list or decide them.
 */
export class ApprovalBroker {
    private readonly requests = new Map<string, StoredRequest>();
    private readonly listeners = new Set<() => void>();
    private readonly ttlMs: number;
    private readonly now: () => number;

    constructor(opts: { ttlMs?: number; now?: () => number } = {}) {
        this.ttlMs = opts.ttlMs ?? DEFAULT_REQUEST_TTL_MS;
        this.now = opts.now ?? Date.now;
    }

    onChange(listener: () => void): () => void {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }

    /** Throws before any work is done when too many requests are already open. */
    assertCapacity(): void {
        this.sweep();
        const open = [...this.requests.values()].filter((r) => OPEN_STATUSES.has(r.status)).length;
        if (open >= MAX_OPEN_REQUESTS) {
            throw new ApprovalError(
                "TOO_MANY_PENDING",
                "Too many requests are waiting for the user; decide or let some expire first",
            );
        }
    }

    create(input: CreateRequestInput): string {
        this.assertCapacity();
        const createdAt = this.now();
        const id = `req_${crypto.randomBytes(24).toString("base64url")}`;
        this.requests.set(id, {
            id,
            kind: input.kind,
            status: input.status,
            required: input.required,
            target: input.target,
            tierId: input.tierId,
            channel: input.channel,
            labels: input.labels ?? [],
            actorId: input.actorId,
            purpose: input.purpose,
            inputJson: JSON.stringify(input.input ?? null),
            payloadJson: input.payload === undefined ? undefined : JSON.stringify(input.payload),
            binding: input.binding,
            sessionId: input.sessionId,
            viewId: input.viewId,
            trace: input.trace,
            createdAt,
            expiresAt: createdAt + this.ttlMs,
        });
        // Drop held payloads on time even if nobody asks again
        setTimeout(() => this.sweep(), this.ttlMs + 50).unref();
        this.changed();
        return id;
    }

    /** Requests the shell can act on, plus failures it should show. Contains private values. */
    list(): ApprovalRequest[] {
        this.sweep();
        return [...this.requests.values()]
            .filter((r) =>
                ["awaiting_confirmation", "awaiting_release", "running", "failed"].includes(
                    r.status,
                ),
            )
            .map((r) => ({
                id: r.id,
                kind: r.kind,
                status: r.status,
                required: r.required,
                target: r.target,
                ...(r.tierId ? { disclosure_tier_id: r.tierId } : {}),
                ...(r.channel ? { channel: r.channel } : {}),
                labels: [...r.labels],
                actor_id: r.actorId,
                ...(r.viewId ? { view_id: r.viewId } : {}),
                purpose: r.purpose,
                input: JSON.parse(r.inputJson) as unknown,
                ...(r.payloadJson !== undefined
                    ? { payload: JSON.parse(r.payloadJson) as unknown }
                    : {}),
                ...(r.shellError ? { shell_error: r.shellError } : {}),
                created_at: r.createdAt,
                expires_at: r.expiresAt,
            }));
    }

    /**
     * Records the user's answer to the decision they were shown and returns the request.
     * Approving a confirmation moves it to `running`, so a second answer cannot start it twice.
     */
    decide(
        id: string,
        stage: ApprovalStage,
        decision: ApprovalDecision,
        typed?: string,
    ): DecidedRequest {
        const req = this.mustGet(id);
        const expected = stage === "confirmation" ? "awaiting_confirmation" : "awaiting_release";
        if (req.status !== expected) {
            throw new ApprovalError("CONFLICT", `Request is ${req.status}, not ${expected}`);
        }
        if (decision === "decline") {
            this.finish(req, "declined");
        } else if (stage === "release") {
            req.status = "released";
            this.changed();
        } else {
            if (req.required === "typed_confirm" && typed?.trim() !== req.target) {
                throw new ApprovalError(
                    "TYPED_CONFIRMATION_MISMATCH",
                    `Type "${req.target}" to confirm`,
                );
            }
            req.status = "running";
            this.changed();
        }
        return { ...req, input: JSON.parse(req.inputJson) as unknown };
    }

    /** Stores the result of a confirmed call, held for release or ready to collect. */
    complete(id: string, status: "awaiting_release" | "released", payload?: unknown): void {
        const req = this.mustGet(id);
        if (req.status !== "running") {
            throw new ApprovalError("CONFLICT", `Request is ${req.status}, not running`);
        }
        req.status = status;
        req.payloadJson = payload === undefined ? undefined : JSON.stringify(payload);
        this.changed();
    }

    /** The detail stays in the shell; the agent only learns that the request failed. */
    fail(id: string, shellError: string): void {
        const req = this.requests.get(id);
        if (!req) {
            return;
        }
        this.finish(req, "failed");
        req.shellError = shellError;
        this.changed();
    }

    /** Agent-side poll. Returns a released payload exactly once, then forgets it. */
    collect(id: string): { status: ApprovalStatus; payload?: unknown } | undefined {
        this.sweep();
        const req = this.requests.get(id);
        // View confirmations belong to the shell-hosted iframe, never to an agent
        if (!req || req.kind === "unit_call") {
            return undefined;
        }
        if (req.status !== "released") {
            return { status: req.status };
        }

        const payload =
            req.payloadJson === undefined ? undefined : (JSON.parse(req.payloadJson) as unknown);
        this.finish(req, "collected");
        return { status: "released", payload };
    }

    /**
     * Whether the user allows the call of a unit, once they have answered. Also no if the question is
     * taken back or expires. Not at once, so that their answer is on record before the call.
     */
    answer$(id: string): Observable<boolean> {
        return new Observable<boolean>((subscriber) => {
            const check = () => {
                const status = this.requests.get(id)?.status;
                if (status !== "awaiting_confirmation") {
                    subscriber.next(status === "running");
                    subscriber.complete();
                }
            };
            subscriber.add(this.onChange(check));
            check();
        }).pipe(observeOn(asapScheduler));
    }

    /** Uses up a confirmed unit call. True at most once, and only for the exact call confirmed. */
    consumeUnitConfirmation(id: string | undefined, binding: string): boolean {
        this.sweep();
        const req = id ? this.requests.get(id) : undefined;
        if (
            !req ||
            req.kind !== "unit_call" ||
            req.status !== "running" ||
            req.binding !== binding
        ) {
            return false;
        }
        this.requests.delete(req.id);
        this.changed();
        return true;
    }

    /**
     * Takes back questions whose answer would no longer mean what the user was shown, and what they
     * allowed that was not done yet.
     */
    withdraw(
        isOver: (req: Readonly<Pick<StoredRequest, "id" | "kind" | "status" | "target" | "sessionId">>) => boolean,
    ): void {
        for (const req of this.requests.values()) {
            if (OPEN_STATUSES.has(req.status) && isOver(req)) {
                this.finish(req, "expired");
            }
        }
    }

    private mustGet(id: string): StoredRequest {
        this.sweep();
        const req = this.requests.get(id);
        if (!req) {
            throw new ApprovalError("NOT_FOUND", "Request not found or expired");
        }
        return req;
    }

    private finish(req: StoredRequest, status: ApprovalStatus): void {
        req.status = status;
        req.payloadJson = undefined;
        req.inputJson = "null";
        this.changed();
    }

    private sweep(): void {
        const now = this.now();
        for (const req of [...this.requests.values()]) {
            if (now >= req.expiresAt + this.ttlMs) {
                this.requests.delete(req.id);
            } else if (now >= req.expiresAt && OPEN_STATUSES.has(req.status)) {
                this.finish(req, "expired");
            }
        }
    }

    private changed(): void {
        for (const cb of this.listeners) cb();
    }
}
