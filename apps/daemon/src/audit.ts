import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
    DecisionRecordSchema,
    type DecisionActor,
    type DecisionOutcome,
    type DecisionRecord,
} from "@wyco/core";

export interface RecordDecisionInput {
    actor: DecisionActor;
    actor_id: string;
    purpose: string;
    action: string;
    outcome: DecisionOutcome;
    details?: Record<string, unknown>;
    at?: number;
}

/**
 * Append-only audit authority recording every gate decision, approval, and release.
 * `details` must never carry capability values, props, notification text or error text.
 */
export class AuditLog {
    private readonly records: DecisionRecord[] = [];
    private readonly filePath?: string;

    constructor(filePath?: string) {
        this.filePath = filePath;
        if (filePath) {
            fs.mkdirSync(path.dirname(filePath), { recursive: true });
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
            ...(input.details ? { details: input.details } : {}),
        });

        this.records.push(entry);
        if (this.filePath) {
            fs.appendFileSync(this.filePath, `${JSON.stringify(entry)}\n`, "utf8");
        }
        return structuredClone(entry);
    }

    list(filter?: { actor_id?: string; outcome?: DecisionOutcome }): DecisionRecord[] {
        return this.records
            .filter((r) => {
                if (filter?.actor_id && r.actor_id !== filter.actor_id) return false;
                if (filter?.outcome && r.outcome !== filter.outcome) return false;
                return true;
            })
            .map((r) => structuredClone(r));
    }
}
