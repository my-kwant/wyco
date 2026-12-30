import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
    DecisionRecordSchema,
    type DecisionActor,
    type DecisionOutcome,
    type DecisionRecord,
    type Requester,
    type RevisionTrace,
} from "@wyco/core";

/** The person using the Trusted Shell. There is only one, so the name says nothing more. */
export const USER = { actor: "user", actor_id: "user" } as const;

/** wyco following its own rules, without asking the user. */
export const POLICY = { actor: "policy", actor_id: "policy" } as const;

export interface RecordDecisionInput {
    actor: DecisionActor;
    actor_id: string;
    purpose: string;
    action: string;
    outcome: DecisionOutcome;
    requested_by?: Requester;
    trace?: RevisionTrace;
    details?: Record<string, unknown>;
    at?: number;
}

/** How many records are kept in memory, to show. The file keeps them all. */
const MAX_KEPT = 5000;
const MAX_READ_BYTES = 8 * 1024 * 1024;

/**
 * The end of a log from earlier runs. Also ends a line that was cut off, so that it can only damage
 * itself and not the next record.
 */
function readLatest(filePath: string): DecisionRecord[] {
    if (!fs.existsSync(filePath)) {
        return [];
    }

    const file = fs.openSync(filePath, "r");
    let text: string;
    try {
        const { size } = fs.fstatSync(file);
        const start = Math.max(0, size - MAX_READ_BYTES);
        const buffer = Buffer.alloc(size - start);
        fs.readSync(file, buffer, 0, buffer.length, start);
        text = buffer.toString("utf8");
    } finally {
        fs.closeSync(file);
    }
    if (text !== "" && !text.endsWith("\n")) {
        fs.appendFileSync(filePath, "\n", "utf8");
    }

    const records: DecisionRecord[] = [];
    for (const line of text.split("\n").slice(-MAX_KEPT - 1)) {
        try {
            records.push(DecisionRecordSchema.parse(JSON.parse(line)));
        } catch {
            // Empty, cut off, or written by another version
        }
    }
    return records;
}

/**
 * Append-only audit authority recording every gate decision, approval, and release.
 * `details` must never carry capability values, inputs, notification text or error text.
 */
export class AuditLog {
    private readonly records: DecisionRecord[] = [];
    private readonly filePath?: string;
    /** The last record may have been cut off, as on a full disk. */
    private hasFailed = false;

    constructor(filePath?: string) {
        this.filePath = filePath;
        if (filePath) {
            fs.mkdirSync(path.dirname(filePath), { recursive: true });
            this.records.push(...readLatest(filePath));
        }
    }

    record(input: RecordDecisionInput): DecisionRecord {
        const entry = DecisionRecordSchema.parse({
            id: `dec_${crypto.randomUUID()}`,
            at: input.at ?? Date.now(),
            actor: input.actor,
            actor_id: input.actor_id,
            purpose: input.purpose,
            action: input.action,
            outcome: input.outcome,
            ...(input.requested_by ? { requested_by: input.requested_by } : {}),
            ...(input.trace ? { trace: input.trace } : {}),
            ...(input.details ? { details: input.details } : {}),
        });

        if (this.filePath) {
            const start = this.hasFailed ? "\n" : "";
            this.hasFailed = true;
            fs.appendFileSync(this.filePath, `${start}${JSON.stringify(entry)}\n`, "utf8");
            this.hasFailed = false;
        }
        this.records.push(entry);
        if (this.records.length > MAX_KEPT) {
            this.records.shift();
        }
        return structuredClone(entry);
    }

    /** Oldest first. `limit` keeps the latest. */
    list(
        filter: { actor_id?: string; outcome?: DecisionOutcome; limit?: number } = {},
    ): DecisionRecord[] {
        return this.records
            .filter((r) => {
                if (filter.actor_id && r.actor_id !== filter.actor_id) {
                    return false;
                }
                if (filter.outcome && r.outcome !== filter.outcome) {
                    return false;
                }
                return true;
            })
            .slice(-(filter.limit ?? MAX_KEPT))
            .map((r) => structuredClone(r));
    }
}
