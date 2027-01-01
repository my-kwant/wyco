import type { CapabilityDescriptor, ConfirmationMode, DaemonFrame, Signal } from "@wyco/core";
import { isAnsweredByWyco, takesControl, type ReportedPress } from "@wyco/core/shell";
import type { ViewPresses } from "./viewPresses.js";
import type { ViewSession } from "./viewSession.js";

/** How a call ended, as the daemon says it. */
export interface CallResult {
    status: "ok" | "awaiting_approval" | "rate_limited" | "error";
    required_confirmation?: ConfirmationMode;
    request_id?: string;
    code?: string;
    message?: string;
    /** The daemon had accepted it, and ended it later. */
    wasOpen?: boolean;
}

/**
 * Sends a call once. Rejects if the daemon can't be reached, or goes away before the call has ended.
 * Then nobody knows whether the call ran.
 */
export type SendCall<Params> = (
    params: Params & { session_id: string },
    onData: (signal: Signal<unknown>) => void,
    abort: AbortSignal,
) => Promise<CallResult>;

export interface CapabilityCall {
    capability_id: string;
    input: unknown;
    confirmation_id?: string;
    /** The press in the view that it follows. */
    press?: ReportedPress;
}

export interface ViewCallsOptions {
    session: ViewSession;
    presses: Pick<ViewPresses, "recent" | "recentOrLate" | "afterEach">;
    once: SendCall<CapabilityCall>;
    stream: SendCall<CapabilityCall>;
    capabilityOf: (id: string) => Callable | undefined;
    /** Asks the user. */
    confirm: (
        capabilityId: string,
        input: unknown,
        required: ConfirmationMode,
        requestId: string,
    ) => Promise<boolean>;
    /** To the view. */
    send: (frame: DaemonFrame) => void;
    reportPress: (sessionId: string, press: ReportedPress) => Promise<unknown>;
}

type Attempt = (
    sessionId: string,
    onData: (signal: Signal<unknown>) => void,
    abort: AbortSignal,
) => Promise<CallResult>;

/** The caller was replaced, or the daemon restarted. Unless it was open by then, the call did not run. */
const SESSION_ENDED = "SESSION_ENDED";

const GONE: CallResult = {
    status: "error",
    code: "UNREACHABLE",
    message: "wyco isn't responding. Try again in a moment.",
};
/** For a call that changes something, and may have done so before it was cut off. */
const OUTCOME_UNKNOWN: CallResult = {
    status: "error",
    code: "OUTCOME_UNKNOWN",
    message: "wyco can't tell whether this was done. Check before you try again.",
};

const RETRY_MS = 3000;

/** What decides how a call is made. */
type Callable = Pick<CapabilityDescriptor, "shape" | "asks_when">;

/** What wyco answers itself is no capability of any source. The view only follows it. */
const ANSWERED_BY_WYCO: Callable = { shape: "stream" };

/** Makes the calls of one open view, and answers it whatever goes wrong. */
export class ViewCalls {
    private readonly options: ViewCallsOptions;
    /** Calls that have not ended, by the view's id for them. */
    private readonly open = new Map<string, AbortController>();
    /** Those of them that ask for a turn with `takeControl()`. */
    private readonly controls = new Set<string>();

    constructor(options: ViewCallsOptions) {
        this.options = options;
        options.presses.afterEach(() => void this.reportPress().catch(() => {}));
    }

    invoke(reqId: string, capabilityId: string, input: unknown): Promise<void> {
        const { once, stream, capabilityOf, confirm, send, presses } = this.options;
        const cap = capabilityOf(capabilityId) ?? (isAnsweredByWyco(capabilityId) ? ANSWERED_BY_WYCO : undefined);
        const isStream = cap?.shape === "stream";
        // A unit that reads for the view can act in its run, and then has this too
        const isRead = cap !== undefined && cap.asks_when === undefined;
        let confirmationId: string | undefined;

        const attempt: Attempt = async (sessionId, onData, abort) => {
            // A stream may be what the press was for, such as takeControl() or a program that changes the light
            const press = isRead && !isStream ? presses.recent() : await presses.recentOrLate();
            const result = await (isStream ? stream : once)(
                {
                    session_id: sessionId,
                    capability_id: capabilityId,
                    input,
                    confirmation_id: confirmationId,
                    ...(press === undefined ? {} : { press }),
                },
                onData,
                abort,
            );
            if (!isRead && result.wasOpen && result.code === SESSION_ENDED) {
                return OUTCOME_UNKNOWN;
            }
            const { status, required_confirmation: required, request_id: requestId } = result;
            if (status !== "awaiting_approval" || !required || !requestId) {
                return result;
            }

            send({ type: "status", req_id: reqId, status: "awaiting_approval" });
            if (!(await confirm(capabilityId, input, required, requestId))) {
                const message = "User denied confirmation in Trusted Shell";
                return { status: "error", code: "USER_DENIED", message };
            }
            confirmationId = requestId;
            return attempt(sessionId, onData, abort);
        };

        if (!isRead) {
            return this.run(reqId, attempt, OUTCOME_UNKNOWN);
        }
        if (takesControl(capabilityId)) {
            this.controls.add(reqId);
        }
        return this.run(reqId, attempt, isStream ? null : GONE);
    }

    /** The view gave up on it. */
    cancel(reqId: string): void {
        this.open.get(reqId)?.abort();
        this.open.delete(reqId);
        this.controls.delete(reqId);
    }

    close(): void {
        for (const abort of this.open.values()) {
            abort.abort();
        }
        this.options.session.close();
    }

    /**
     * All other calls say themselves which press they follow. But a view that waits for its turn with
     * `takeControl()` makes none when the user presses something there, and should get its turn all the same.
     */
    private async reportPress(): Promise<void> {
        const { session, presses, reportPress } = this.options;
        const press = presses.recent();
        const sessionId = this.controls.size > 0 && press ? await session.id() : null;
        if (sessionId && press) {
            await reportPress(sessionId, press);
        }
    }

    /**
     * `whenGone` is what the view hears if wyco goes away during the call. Null for a stream that only reads: it
     * starts again once wyco is back. Until then its last value stays on screen, and the shell says why.
     */
    private async run(reqId: string, attempt: Attempt, whenGone: CallResult | null): Promise<void> {
        const { send } = this.options;
        const abort = new AbortController();
        this.open.set(reqId, abort);
        let wasSent = false;
        let hasData = false;
        const onData = (signal: Signal<unknown>) => {
            hasData = true;
            send({ type: "data", req_id: reqId, signal });
        };

        let result: CallResult | null = null;
        while (!result) {
            try {
                result = await this.withSession((id) => {
                    wasSent = true;
                    return attempt(id, onData, abort.signal);
                }, abort.signal);
            } catch {
                if (abort.signal.aborted) {
                    return;
                }
                if (whenGone === null) {
                    await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
                } else {
                    result = wasSent ? whenGone : GONE;
                }
            }
        }

        this.open.delete(reqId);
        this.controls.delete(reqId);
        const { status, code = "INVOKE_ERROR", message = "Capability invocation failed" } = result;
        if (status === "ok") {
            send({ type: "complete", req_id: reqId });
        } else if (code !== SESSION_ENDED) {
            send({ type: "error", req_id: reqId, code, message });
        } else if (!hasData) {
            const message = "This app was updated. Reload it to continue.";
            send({ type: "error", req_id: reqId, code, message });
        }
        // Otherwise the last value stays on screen, and the tile offers to reload
    }

    /**
     * Sends a call again with a new session if its own has ended. That is safe: it did not run, or it
     * was a stream that only reads.
     */
    private async withSession(
        attempt: (sessionId: string) => Promise<CallResult>,
        abort: AbortSignal,
    ): Promise<CallResult> {
        const { session } = this.options;
        for (let isRenewed = false; ; isRenewed = true) {
            const id = await session.id();
            abort.throwIfAborted();
            if (id === null) {
                return { status: "error", code: SESSION_ENDED };
            }

            const result = await attempt(id);
            if (result.code !== SESSION_ENDED || (isRenewed && !result.wasOpen)) {
                return result;
            }
            session.forget(id);
        }
    }
}
