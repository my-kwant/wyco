import type { Context } from "hono";
import { RevisionError } from "../units/revisions.js";
import { SessionError } from "../units/sessions.js";
import { ApprovalError } from "../gate/approvals.js";
import { UnitError } from "../gate/unit-set.js";

function approvalErrorStatus(err: ApprovalError) {
    switch (err.code) {
        case "NOT_FOUND":
            return 404;
        case "TOO_MANY_PENDING":
            return 429;
        default:
            return 409;
    }
}

/**
 * HTTP status for the outcome of a call. A call that waits for approval is accepted (202) when
 * the caller can collect it later, and refused (403) when it has to be made again.
 */
export function callStatus<Waiting extends 202 | 403>(outcome: string, whenWaiting: Waiting) {
    switch (outcome) {
        case "ok":
            return 200;
        case "awaiting_approval":
            return whenWaiting;
        case "rate_limited":
            return 429;
        default:
            return 400;
    }
}

/** Answers a request that failed, without quoting anything unexpected. */
export function answerError(err: unknown, c: Context): Response {
    if (err instanceof ApprovalError) {
        return c.json({ code: err.code, error: err.message }, approvalErrorStatus(err));
    }
    if (err instanceof RevisionError) {
        const status = err.code === "NOT_FOUND" ? 404 : 409;
        return c.json({ code: err.code, error: err.message }, status);
    }
    if (err instanceof SessionError) {
        const status = err.code === "NOT_INSTALLED" ? 403 : 409;
        return c.json({ code: err.code, error: err.message }, status);
    }
    if (err instanceof UnitError) {
        return c.json({ code: "CONFLICT", error: err.message }, 409);
    }
    if (err instanceof SyntaxError) {
        return c.json({ error: "Malformed JSON body" }, 400);
    }
    // Unexpected errors may quote private values; keep the detail in the daemon's own log
    console.error("wyco daemon request error:", err);
    return c.json({ error: "Internal error" }, 500);
}
