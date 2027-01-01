import crypto from "node:crypto";
import { Subject, type Observable } from "rxjs";
import { z } from "zod";
import { CORE, type OfferedCapability } from "../sources/registry.js";
import { SlidingWindowRateLimiter } from "./ratelimit.js";

const MessageSchema = z.object({ level: z.enum(["info", "warn", "alert"]), message: z.string() });

export interface UnitNotification extends z.infer<typeof MessageSchema> {
    id: string;
    unit_id: string;
    at: number;
}

const MAX_PER_MINUTE = 30;
const MAX_LENGTH = 1000;
const KEPT = 200;

/** The messages that units leave for the user. */
export class Inbox {
    private messages: UnitNotification[] = [];
    private readonly added = new Subject<UnitNotification>();
    private readonly rateLimiter = new SlidingWindowRateLimiter();

    readonly added$: Observable<UnitNotification> = this.added.asObservable();

    /** What a unit lists to leave messages here, like a capability of any other source. */
    readonly offered: OfferedCapability = {
        descriptor: {
            id: `${CORE}.notify`,
            server_id: CORE,
            description: `Put a message in the user's inbox. At most ${MAX_PER_MINUTE} a minute, and more are dropped.`,
            shape: "action",
            labels: [],
            // It stays on this computer, and the user reads it anyway
            asks_when: "never",
            input_schema: {
                type: "object",
                properties: { level: { type: "string", enum: ["info", "warn", "alert"] }, message: { type: "string" } },
                required: ["level", "message"],
                additionalProperties: false,
            },
            output_schema: { type: "null" },
            tiers: { full: { reduce: "full" } },
            tier_order: ["full"],
            attested: true,
        },
        declared: { labels: [], shape: "action", asks_when: "never" },
        onlyForUnits: true,
        invoker: async (input, caller) => {
            if (caller) {
                this.add(caller.unitId, MessageSchema.parse(input));
            }
        },
    };

    /** Oldest first. */
    list(unitId?: string): UnitNotification[] {
        return this.messages.filter((message) => !unitId || message.unit_id === unitId);
    }

    /** Drops what a removed unit said. Another one may get the ID later. */
    forget(unitId: string): void {
        this.messages = this.messages.filter((message) => message.unit_id !== unitId);
    }

    /** Drops one too many without an error: that would end a program which doesn't expect it. */
    private add(unitId: string, { level, message }: z.infer<typeof MessageSchema>): void {
        if (!this.rateLimiter.checkAndConsume(unitId, MAX_PER_MINUTE).allowed) {
            return;
        }
        const added = {
            id: crypto.randomUUID(),
            unit_id: unitId,
            level,
            message: message.slice(0, MAX_LENGTH),
            at: Date.now(),
        };
        this.messages = [...this.messages, added].slice(-KEPT);
        this.added.next(added);
    }
}
