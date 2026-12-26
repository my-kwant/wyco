import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import {
    decodeClientFrame,
    encodeFrame,
    type DaemonFrame,
    type NotificationLevel,
    type Signal,
} from "@wyco/core";
import { Subject } from "rxjs";
import type { WycoGate } from "./gate.js";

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
    proc: ChildProcessWithoutNullStreams;
    bundlePath: string;
    activeRequests: Map<string, AbortController>;
    stopped: boolean;
}

export type StreamListener = (signal: Signal<unknown>) => void;
export type NotificationListener = (notif: WatcherNotification) => void;

export function resolveDenoBinary(): string {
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
    private readonly notifications: WatcherNotification[] = [];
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

    /** Drops what an older version of a program sent, which a newer view may not understand. */
    forgetEmissions(appId: string): void {
        this.recentEmissions.delete(`${appId}:watcher`);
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

        const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
        rl.on("line", (line) => {
            const trimmed = line.trim();
            if (!trimmed) return;
            void this.handleWorkerLine(worker, trimmed, sendToWorker);
        });

        proc.stderr.on("data", (chunk: Buffer) => {
            const msg = chunk.toString("utf8").trim();
            if (msg.length > 0) {
                this.recordError(appId, "stderr", msg);
            }
        });

        proc.on("exit", (code) => {
            this.cleanupWorkerState(worker);
            const currentApp = this.gate.getApp(appId);
            // A program that was slow to stop may already have a successor
            if (currentApp && !this.workers.has(appId)) {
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

        for (const ctrl of worker.activeRequests.values()) {
            ctrl.abort();
        }
        worker.activeRequests.clear();

        if (worker.proc.stdin.writable) {
            worker.proc.stdin.end();
        }
        worker.proc.kill("SIGTERM");

        await new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
                worker.proc.kill("SIGKILL");
                resolve();
            }, 1500);
            worker.proc.once("exit", () => {
                clearTimeout(timer);
                resolve();
            });
        });

        this.cleanupWorkerState(worker);
        const app = this.gate.getApp(appId);
        if (app) {
            app.lifecycle = "stopped";
        }
    }

    async shutdown(): Promise<void> {
        const ids = [...this.workers.keys()];
        await Promise.all(ids.map((id) => this.stopWatcher(id)));
    }

    private cleanupWorkerState(worker: RunningWorker): void {
        for (const ctrl of worker.activeRequests.values()) {
            ctrl.abort();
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
                const ctrl = worker.activeRequests.get(frame.req_id);
                if (ctrl) {
                    ctrl.abort();
                    worker.activeRequests.delete(frame.req_id);
                }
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
                const ctrl = new AbortController();
                worker.activeRequests.set(frame.req_id, ctrl);

                sendToWorker({ type: "status", req_id: frame.req_id, status: "pending" });

                const cap = this.gate.registry.get(frame.capability_id)?.descriptor;
                if (cap?.shape === "stream") {
                    const res = await this.gate.streamAsApp({
                        sessionId: worker.sessionId,
                        capabilityId: frame.capability_id,
                        input: frame.input,
                        signal: ctrl.signal,
                    });
                    if (res.status !== "ok") {
                        worker.activeRequests.delete(frame.req_id);
                        if (res.status === "awaiting_approval") {
                            sendToWorker({
                                type: "status",
                                req_id: frame.req_id,
                                status: "awaiting_approval",
                            });
                            sendToWorker({
                                type: "error",
                                req_id: frame.req_id,
                                code: "APPROVAL_REQUIRED",
                                message: `Confirmation required: ${res.required_confirmation}`,
                            });
                        } else if (res.status === "rate_limited") {
                            sendToWorker({
                                type: "status",
                                req_id: frame.req_id,
                                status: "rate_limited",
                            });
                            sendToWorker({
                                type: "error",
                                req_id: frame.req_id,
                                code: "RATE_LIMITED",
                                message: res.message,
                            });
                        } else {
                            sendToWorker({
                                type: "error",
                                req_id: frame.req_id,
                                code: res.code,
                                message: res.message,
                            });
                        }
                        return;
                    }

                    sendToWorker({ type: "status", req_id: frame.req_id, status: "live" });
                    try {
                        for await (const sig of res.stream) {
                            if (ctrl.signal.aborted || worker.stopped) break;
                            sendToWorker({ type: "data", req_id: frame.req_id, signal: sig });
                        }
                        if (!ctrl.signal.aborted && !worker.stopped) {
                            sendToWorker({ type: "complete", req_id: frame.req_id });
                        }
                    } catch (err) {
                        if (!ctrl.signal.aborted && !worker.stopped) {
                            sendToWorker({
                                type: "error",
                                req_id: frame.req_id,
                                code: "STREAM_ERROR",
                                message: err instanceof Error ? err.message : String(err),
                            });
                        }
                    } finally {
                        worker.activeRequests.delete(frame.req_id);
                    }
                    return;
                }

                // One-shot request / fire
                const res = await this.gate.invokeAsApp({
                    sessionId: worker.sessionId,
                    capabilityId: frame.capability_id,
                    input: frame.input,
                });
                worker.activeRequests.delete(frame.req_id);

                if (res.status === "ok" && res.signal) {
                    sendToWorker({ type: "data", req_id: frame.req_id, signal: res.signal });
                    sendToWorker({ type: "complete", req_id: frame.req_id });
                } else if (res.status === "awaiting_approval") {
                    sendToWorker({
                        type: "status",
                        req_id: frame.req_id,
                        status: "awaiting_approval",
                    });
                    sendToWorker({
                        type: "error",
                        req_id: frame.req_id,
                        code: "APPROVAL_REQUIRED",
                        message: `Confirmation required: ${res.required_confirmation}`,
                    });
                } else if (res.status === "rate_limited") {
                    sendToWorker({
                        type: "status",
                        req_id: frame.req_id,
                        status: "rate_limited",
                    });
                    sendToWorker({
                        type: "error",
                        req_id: frame.req_id,
                        code: "RATE_LIMITED",
                        message: res.message ?? "Rate limit exceeded",
                    });
                } else {
                    sendToWorker({
                        type: "error",
                        req_id: frame.req_id,
                        code: res.code ?? "INVOKE_ERROR",
                        message: res.message ?? "Invocation failed",
                    });
                }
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
