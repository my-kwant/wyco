import { z } from "zod";
import { AnySignalSchema } from "./signal.js";

const NotificationLevelSchema = z.enum(["info", "warn", "alert"]);
export type NotificationLevel = z.infer<typeof NotificationLevelSchema>;

const WireStatusValueSchema = z.enum([
    "pending",
    "awaiting_approval",
    "live",
    "rate_limited",
]);

/** Client -> Daemon frames (Deno stdin/stdout IPC, iframe MessageChannel, HTTP/SSE). */
const InvokeFrameSchema = z
    .object({
        type: z.literal("invoke"),
        req_id: z.string().min(1),
        capability_id: z.string().min(1),
        input: z.unknown(),
    })
    .strict();

const CancelFrameSchema = z
    .object({
        type: z.literal("cancel"),
        req_id: z.string().min(1),
    })
    .strict();

const EmitFrameSchema = z
    .object({
        type: z.literal("emit"),
        value: z.unknown(),
    })
    .strict();

const NotifyFrameSchema = z
    .object({
        type: z.literal("notify"),
        level: NotificationLevelSchema,
        message: z.string().min(1),
    })
    .strict();

export const ClientFrameSchema = z.discriminatedUnion("type", [
    InvokeFrameSchema,
    CancelFrameSchema,
    EmitFrameSchema,
    NotifyFrameSchema,
]);
export type ClientFrame = z.infer<typeof ClientFrameSchema>;

/** Daemon -> Client frames. */
/** The first one that a program gets. It has no input if the unit takes none. */
const StartFrameSchema = z
    .object({
        type: z.literal("start"),
        input: z.unknown(),
    })
    .strict();

const StatusFrameSchema = z
    .object({
        type: z.literal("status"),
        req_id: z.string().min(1),
        status: WireStatusValueSchema,
    })
    .strict();

const DataFrameSchema = z
    .object({
        type: z.literal("data"),
        req_id: z.string().min(1),
        signal: AnySignalSchema,
    })
    .strict();

const CompleteFrameSchema = z
    .object({
        type: z.literal("complete"),
        req_id: z.string().min(1),
    })
    .strict();

const ErrorFrameSchema = z
    .object({
        type: z.literal("error"),
        req_id: z.string().min(1),
        code: z.string().min(1),
        message: z.string(),
        details: z.record(z.unknown()).optional(),
    })
    .strict();

export const DaemonFrameSchema = z.discriminatedUnion("type", [
    StartFrameSchema,
    StatusFrameSchema,
    DataFrameSchema,
    CompleteFrameSchema,
    ErrorFrameSchema,
]);
export type DaemonFrame = z.infer<typeof DaemonFrameSchema>;

/** Encode a wire frame as a single NDJSON line. */
export function encodeFrame(frame: ClientFrame | DaemonFrame): string {
    return `${JSON.stringify(frame)}\n`;
}

/** Parse and validate an NDJSON line as a Client -> Daemon frame. */
export function decodeClientFrame(line: string): ClientFrame {
    return ClientFrameSchema.parse(JSON.parse(line));
}
