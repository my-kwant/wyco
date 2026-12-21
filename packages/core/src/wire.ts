import { z } from "zod";
import { AnySignalSchema } from "./signal.js";

export const NotificationLevelSchema = z.enum(["info", "warn", "alert"]);
export type NotificationLevel = z.infer<typeof NotificationLevelSchema>;

export const WireStatusValueSchema = z.enum([
    "pending",
    "awaiting_approval",
    "live",
    "rate_limited",
]);
export type WireStatusValue = z.infer<typeof WireStatusValueSchema>;

/** Client -> Daemon frames (Deno stdin/stdout IPC, iframe MessageChannel, HTTP/SSE). */
export const InvokeFrameSchema = z
    .object({
        type: z.literal("invoke"),
        req_id: z.string().min(1),
        capability_id: z.string().min(1),
        input: z.unknown(),
    })
    .strict();
export type InvokeFrame = z.infer<typeof InvokeFrameSchema>;

export const SubscribeStreamFrameSchema = z
    .object({
        type: z.literal("subscribe_stream"),
        req_id: z.string().min(1),
        stream_id: z.string().min(1),
    })
    .strict();
export type SubscribeStreamFrame = z.infer<typeof SubscribeStreamFrameSchema>;

export const CancelFrameSchema = z
    .object({
        type: z.literal("cancel"),
        req_id: z.string().min(1),
    })
    .strict();
export type CancelFrame = z.infer<typeof CancelFrameSchema>;

export const EmitFrameSchema = z
    .object({
        type: z.literal("emit"),
        value: z.unknown(),
    })
    .strict();
export type EmitFrame = z.infer<typeof EmitFrameSchema>;

export const NotifyFrameSchema = z
    .object({
        type: z.literal("notify"),
        level: NotificationLevelSchema,
        message: z.string().min(1),
    })
    .strict();
export type NotifyFrame = z.infer<typeof NotifyFrameSchema>;

export const ClientFrameSchema = z.discriminatedUnion("type", [
    InvokeFrameSchema,
    SubscribeStreamFrameSchema,
    CancelFrameSchema,
    EmitFrameSchema,
    NotifyFrameSchema,
]);
export type ClientFrame = z.infer<typeof ClientFrameSchema>;

/** Daemon -> Client frames. */
export const StatusFrameSchema = z
    .object({
        type: z.literal("status"),
        req_id: z.string().min(1),
        status: WireStatusValueSchema,
    })
    .strict();
export type StatusFrame = z.infer<typeof StatusFrameSchema>;

export const DataFrameSchema = z
    .object({
        type: z.literal("data"),
        req_id: z.string().min(1),
        signal: AnySignalSchema,
    })
    .strict();
export type DataFrame = z.infer<typeof DataFrameSchema>;

export const CompleteFrameSchema = z
    .object({
        type: z.literal("complete"),
        req_id: z.string().min(1),
    })
    .strict();
export type CompleteFrame = z.infer<typeof CompleteFrameSchema>;

export const ErrorFrameSchema = z
    .object({
        type: z.literal("error"),
        req_id: z.string().min(1),
        code: z.string().min(1),
        message: z.string(),
        details: z.record(z.unknown()).optional(),
    })
    .strict();
export type ErrorFrame = z.infer<typeof ErrorFrameSchema>;

export const DaemonFrameSchema = z.discriminatedUnion("type", [
    StatusFrameSchema,
    DataFrameSchema,
    CompleteFrameSchema,
    ErrorFrameSchema,
]);
export type DaemonFrame = z.infer<typeof DaemonFrameSchema>;

export const WireFrameSchema = z.union([ClientFrameSchema, DaemonFrameSchema]);
export type WireFrame = z.infer<typeof WireFrameSchema>;

/** Encode a wire frame as a single NDJSON line. */
export function encodeFrame(frame: WireFrame): string {
    return `${JSON.stringify(frame)}\n`;
}

/** Parse and validate an NDJSON line as a Client -> Daemon frame. */
export function decodeClientFrame(line: string): ClientFrame {
    return ClientFrameSchema.parse(JSON.parse(line));
}

/** Parse and validate an NDJSON line as a Daemon -> Client frame. */
export function decodeDaemonFrame(line: string): DaemonFrame {
    return DaemonFrameSchema.parse(JSON.parse(line));
}
