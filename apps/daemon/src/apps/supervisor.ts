import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    decodeClientFrame,
    encodeFrame,
    lineReader,
    type DaemonFrame,
    type NotificationLevel,
    type Signal,
} from "@wyco/core";
import { Subject, type Subscription } from "rxjs";
import { HeldAnswerError, type AppCallRefusal, type WycoGate } from "../gate/gate.js";
import type { SlotProvider } from "./slots.js";

export interface WatcherNotification {
    id: string;
    app_id: string;
    level: NotificationLevel;
    message: string;
    at: number;
}

export interface GatedErrorEntry {
    app_id: string;
    source: "stderr" | "output_validation" | "protocol";
    message: string;
    at: number;
}

interface RunningWorker {
    appId: string;
    /** What the program acts as. Ends when it is stopped or replaced. */
    sessionId: string;
    /** Another app may have the ID by the time that this program has stopped. */
    slot: SlotProvider;
    proc: ChildProcessWithoutNullStreams;
    bundlePath: string;
    activeRequests: Map<string, Subscription>;
    stopped: boolean;
}

export type StreamListener = (signal: Signal<unknown>) => void;
export type NotificationListener = (notif: WatcherNotification) => void;

function resolveDenoBinary(): string {
    if (process.env.WYCO_DENO_BIN && fs.existsSync(process.env.WYCO_DENO_BIN)) {
        return process.env.WYCO_DENO_BIN;
    }
    const homeDeno = path.join(os.homedir(), ".deno", "bin", "deno");
    if (fs.existsSync(homeDeno)) {
        return homeDeno;
    }
    return "deno";
}

/**
 * Supervises default-deny Deno watcher workers (`deno run --deny-all --no-remote --no-npm`)
 * over `stdin`/`stdout` NDJSON IPC.
 * - Routes worker `invoke` frames through `WycoGate`.
 * - Validates worker `emit` frames against `output_schema` and fans out `Signal<O>` to subscribers.
 * - Rate-limits `notify` frames and captures `stderr` in a Trusted-Shell-only gated error log.
 */
export class WorkerSupervisor {
    private readonly gate: WycoGate;
    private readonly denoBin: string;
    private readonly workers = new Map<string, RunningWorker>();
    private readonly streamListeners = new Map<string, Set<StreamListener>>();
    private readonly recentEmissions = new Map<string, Signal<unknown>[]>();
    private notifications: WatcherNotification[] = [];
    private readonly notificationListeners = new Set<NotificationListener>();
    private readonly errorLogs = new Map<string, GatedErrorEntry[]>();
    private readonly programChanges = new Subject<string>();

    /** The app ID each time a program starts, stops or fails. */
    readonly programChanges$ = this.programChanges.asObservable();

    constructor(gate: WycoGate, denoBin = resolveDenoBinary()) {
        this.gate = gate;
        this.denoBin = denoBin;
    }

    isRunning(appId: string): boolean {
        return this.workers.has(appId);
    }

    getNotifications(appId?: string): WatcherNotification[] {
        return this.notifications
            .filter((n) => !appId || n.app_id === appId)
            .map((n) => structuredClone(n));
    }

    /** Trusted-Shell-only runtime error log (never auto-returned to LLM). */
    getGatedErrors(appId: string): GatedErrorEntry[] {
        return (this.errorLogs.get(appId) ?? []).map((e) => structuredClone(e));
    }

    getRecentEmissions(appId: string, streamId = "watcher"): Signal<unknown>[] {
        return (this.recentEmissions.get(`${appId}:${streamId}`) ?? []).map((s) =>
            structuredClone(s),
        );
    }

    /**
     * Drops what an older version of a program sent. A newer view may not understand it, or may be
     * allowed to send it on without asking.
     */
    forgetEmissions(appId: string): void {
        this.recentEmissions.delete(`${appId}:watcher`);
    }

    /** Drops what the program of a removed app told the user. Another app may get the ID later. */
    forgetMessages(appId: string): void {
        this.errorLogs.delete(appId);
        this.notifications = this.notifications.filter((n) => n.app_id !== appId);
    }

    subscribeStream(appId: string, streamId: string, listener: StreamListener): () => void {
        const key = `${appId}:${streamId}`;
        let set = this.streamListeners.get(key);
        if (!set) {
            set = new Set();
            this.streamListeners.set(key, set);
        }
        set.add(listener);
        return () => {
            set?.delete(listener);
        };
    }

    onNotification(listener: NotificationListener): () => void {
        this.notificationListeners.add(listener);
        return () => {
            this.notificationListeners.delete(listener);
        };
    }

    startWatcher(appId: string, bundledCode: string): void {
        const app = this.gate.getApp(appId);
        if (!app?.active) {
            throw new Error(`Application "${appId}" must be approved before starting watcher`);
        }
        if (!app.active.manifest.components.watcher) {
            throw new Error(`Application "${appId}" has no watcher component`);
        }
        if (this.workers.has(appId)) {
            throw new Error(`Watcher for "${appId}" is already running`);
        }

        const session = this.gate.openSession(appId, "watcher");
        const bundleDir = path.join(os.tmpdir(), "wyco-workers");
        fs.mkdirSync(bundleDir, { recursive: true });
        const bundlePath = path.join(bundleDir, `${appId}_${crypto.randomUUID()}.mjs`);
        fs.writeFileSync(bundlePath, bundledCode, "utf8");

        const proc = spawn(
            this.denoBin,
            [
                "run",
                "--no-prompt",
                "--no-remote",
                "--no-npm",
                "--deny-read",
                "--deny-write",
                "--deny-net",
                "--deny-env",
                "--deny-sys",
                "--deny-run",
                "--deny-ffi",
                "--deny-import",
                bundlePath,
            ],
            {
                stdio: ["pipe", "pipe", "pipe"],
                env: {},
            },
        );

        const worker: RunningWorker = {
            appId,
            sessionId: session.id,
            slot: app.slot,
            proc,
            bundlePath,
            activeRequests: new Map(),
            stopped: false,
        };
        this.workers.set(appId, worker);
        app.lifecycle = "running";
        this.programChanges.next(appId);

        const sendToWorker = (frame: DaemonFrame) => {
            if (worker.stopped || !proc.stdin.writable) return;
            proc.stdin.write(encodeFrame(frame));
        };

        proc.stdout.on("data", lineReader((line) => void this.handleWorkerLine(worker, line, sendToWorker)));

        proc.stderr.on("data", (chunk: Buffer) => {
            const msg = chunk.toString("utf8").trim();
            if (msg.length > 0) {
                this.recordError(appId, "stderr", msg);
            }
        });

        // A write to a program that just ended must not take the daemon down
        proc.stdin.on("error", () => {});
        proc.on("error", (err) => this.recordError(appId, "stderr", `Deno could not start: ${err.message}`));

        // Not "exit": the last lines it wrote may still be unread then
        proc.on("close", (code) => {
            this.cleanupWorkerState(worker);
            const currentApp = this.gate.getApp(appId);
            // A program that was slow to stop may already have a successor
            if (currentApp?.slot === worker.slot && !this.workers.has(appId)) {
                currentApp.lifecycle = worker.stopped || code === 0 ? "stopped" : "errored";
            }
            this.programChanges.next(appId);
        });
    }

    async stopWatcher(appId: string): Promise<void> {
        const worker = this.workers.get(appId);
        if (!worker) return;
        worker.stopped = true;
        this.gate.endSession(worker.sessionId);

        for (const request of worker.activeRequests.values()) {
            request.unsubscribe();
        }
        worker.activeRequests.clear();

        if (worker.proc.stdin.writable) {
            worker.proc.stdin.end();
        }
        worker.proc.kill("SIGTERM");

        await new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
                worker.proc.kill("SIGKILL");
                // Something that it started may hold these open for longer
                worker.proc.stdout.destroy();
                worker.proc.stderr.destroy();
            }, 1500);
            worker.proc.once("close", () => {
                clearTimeout(timer);
                resolve();
            });
        });

        this.cleanupWorkerState(worker);
        const app = this.gate.getApp(appId);
        if (app?.slot === worker.slot) {
            app.lifecycle = "stopped";
        }
    }

    async shutdown(): Promise<void> {
        const ids = [...this.workers.keys()];
        await Promise.all(ids.map((id) => this.stopWatcher(id)));
    }

    private cleanupWorkerState(worker: RunningWorker): void {
        for (const request of worker.activeRequests.values()) {
            request.unsubscribe();
        }
        worker.activeRequests.clear();
        this.gate.endSession(worker.sessionId);
        if (this.workers.get(worker.appId) === worker) {
            this.workers.delete(worker.appId);
        }
        try {
            fs.rmSync(worker.bundlePath, { force: true });
        } catch {
            // ignore cleanup errors
        }
    }

    private recordError(
        appId: string,
        source: GatedErrorEntry["source"],
        message: string,
    ): void {
        const list = this.errorLogs.get(appId) ?? [];
        list.push({ app_id: appId, source, message, at: Date.now() });
        if (list.length > 100) list.shift();
        this.errorLogs.set(appId, list);
    }

    private async handleWorkerLine(
        worker: RunningWorker,
        line: string,
        sendToWorker: (frame: DaemonFrame) => void,
    ): Promise<void> {
        let frame;
        try {
            frame = decodeClientFrame(line);
        } catch (err) {
            this.recordError(
                worker.appId,
                "protocol",
                `Invalid frame from watcher: ${err instanceof Error ? err.message : String(err)}`,
            );
            return;
        }

        // Replaced or stopped, and about to be ended: nothing it still says counts
        if (!this.gate.callerOf(worker.sessionId)) {
            return;
        }

        switch (frame.type) {
            case "cancel": {
                worker.activeRequests.get(frame.req_id)?.unsubscribe();
                worker.activeRequests.delete(frame.req_id);
                return;
            }

            case "emit": {
                const validated = this.gate.validateWatcherEmission(worker.appId, frame.value);
                if (!validated.ok) {
                    this.recordError(
                        worker.appId,
                        "output_validation",
                        `${validated.code}: ${validated.errors.join("; ")}`,
                    );
                    return;
                }
                const key = `${worker.appId}:watcher`;
                const recent = this.recentEmissions.get(key) ?? [];
                recent.push(validated.signal);
                if (recent.length > 100) recent.shift();
                this.recentEmissions.set(key, recent);

                const listeners = this.streamListeners.get(key);
                if (listeners) {
                    for (const cb of listeners) {
                        cb(structuredClone(validated.signal));
                    }
                }
                return;
            }

            case "notify": {
                const decision = this.gate.checkNotify(
                    worker.appId,
                    frame.level,
                );
                if (!decision.allowed) {
                    return;
                }
                const notif: WatcherNotification = {
                    id: crypto.randomUUID(),
                    app_id: worker.appId,
                    level: frame.level,
                    message: frame.message,
                    at: Date.now(),
                };
                this.notifications.push(notif);
                if (this.notifications.length > 200) this.notifications.shift();
                for (const cb of this.notificationListeners) {
                    cb(structuredClone(notif));
                }
                return;
            }

            case "invoke": {
                const { req_id } = frame;
                sendToWorker({ type: "status", req_id, status: "pending" });

                const res = this.gate.callAsApp({
                    sessionId: worker.sessionId,
                    capabilityId: frame.capability_id,
                    input: frame.input,
                });
                if (res.status !== "ok") {
                    for (const answer of refusalFrames(req_id, res)) {
                        sendToWorker(answer);
                    }
                    return;
                }

                sendToWorker({ type: "status", req_id, status: "live" });
                const request = res.signal$.subscribe({
                    next: (signal) => sendToWorker({ type: "data", req_id, signal }),
                    complete: () => sendToWorker({ type: "complete", req_id }),
                    error: (err) => {
                        const isStream = this.gate.registry.get(frame.capability_id)?.descriptor.shape === "stream";
                        const detail = err instanceof Error ? err.message : String(err);
                        console.error(`wyco: ${worker.appId}: ${frame.capability_id} failed: ${detail}`);
                        if (err instanceof HeldAnswerError) {
                            sendToWorker({ type: "error", req_id, code: err.code, message: err.message });
                            return;
                        }
                        // As for views: an answer's error may quote private values
                        const message = isStream ? detail : "Capability invocation failed";
                        sendToWorker({ type: "error", req_id, code: "CALL_FAILED", message });
                    },
                });
                worker.activeRequests.set(req_id, request);
                request.add(() => worker.activeRequests.delete(req_id));
                return;
            }

            case "subscribe_stream": {
                sendToWorker({
                    type: "error",
                    req_id: frame.req_id,
                    code: "UNSUPPORTED",
                    message: "Watcher-to-watcher stream subscription not supported in v1",
                });
                return;
            }
        }
    }
}

/** Tells a program why its call did not run. */
function refusalFrames(req_id: string, refusal: AppCallRefusal): DaemonFrame[] {
    switch (refusal.status) {
        case "awaiting_approval":
            return [
                { type: "status", req_id, status: "awaiting_approval" },
                {
                    type: "error",
                    req_id,
                    code: "APPROVAL_REQUIRED",
                    message: `Confirmation required: ${refusal.required_confirmation}`,
                },
            ];
        case "rate_limited":
            return [
                { type: "status", req_id, status: "rate_limited" },
                { type: "error", req_id, code: "RATE_LIMITED", message: refusal.message },
            ];
        case "error":
            return [{ type: "error", req_id, code: refusal.code, message: refusal.message }];
    }
}
