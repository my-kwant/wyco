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
} from "@wyco/core";
import {
    BehaviorSubject,
    NEVER,
    ReplaySubject,
    Subject,
    dematerialize,
    materialize,
    switchMap,
    type Observable,
    type Subscription,
} from "rxjs";
import { HeldAnswerError, type UnitCallRefusal, type WycoGate } from "../gate/gate.js";
import type { SlotProvider } from "./slots.js";

export interface UnitNotification {
    id: string;
    unit_id: string;
    level: NotificationLevel;
    message: string;
    at: number;
}

export interface GatedErrorEntry {
    unit_id: string;
    source: "stderr" | "output_validation" | "protocol";
    message: string;
    at: number;
}

interface RunningWorker {
    unitId: string;
    /** What the program acts as. Ends when it is stopped or replaced. */
    sessionId: string;
    /** Another unit may have the ID by the time that this program has stopped. */
    slot: SlotProvider;
    /** What it sent, for those who follow it. */
    output: ReplaySubject<unknown>;
    proc: ChildProcessWithoutNullStreams;
    bundlePath: string;
    activeRequests: Map<string, Subscription>;
    stopped: boolean;
}

export type NotificationListener = (notif: UnitNotification) => void;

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

/** How many of the latest values somebody gets who starts to follow a unit. */
const KEPT_VALUES = 100;

/**
 * Runs units in the background, each in a Deno process without any access of its own
 * (`deno run --deny-all --no-remote --no-npm`), over `stdin`/`stdout` NDJSON IPC.
 * - Routes worker `invoke` frames through `WycoGate`.
 * - Checks worker `emit` frames against the unit's output, and passes them on to those who follow it.
 * - Rate-limits `notify` frames and captures `stderr` in a Trusted-Shell-only gated error log.
 */
export class WorkerSupervisor {
    private readonly gate: WycoGate;
    private readonly denoBin: string;
    private readonly workers = new Map<string, RunningWorker>();
    /** The output of the latest run of each unit. */
    private readonly outputs = new Map<string, BehaviorSubject<ReplaySubject<unknown> | null>>();
    private notifications: UnitNotification[] = [];
    private readonly notificationListeners = new Set<NotificationListener>();
    private readonly errorLogs = new Map<string, GatedErrorEntry[]>();
    private readonly programChanges = new Subject<string>();

    private readonly ended = new Subject<string>();

    /** The unit ID each time a program starts, stops or fails. */
    readonly programChanges$ = this.programChanges.asObservable();
    /** The unit ID each time a program ends without having been stopped. */
    readonly ended$ = this.ended.asObservable();

    constructor(gate: WycoGate, denoBin = resolveDenoBinary()) {
        this.gate = gate;
        this.denoBin = denoBin;
    }

    isRunning(unitId: string): boolean {
        return this.workers.has(unitId);
    }

    getNotifications(unitId?: string): UnitNotification[] {
        return this.notifications
            .filter((n) => !unitId || n.unit_id === unitId)
            .map((n) => structuredClone(n));
    }

    /** Trusted-Shell-only runtime error log (never auto-returned to LLM). */
    getGatedErrors(unitId: string): GatedErrorEntry[] {
        return (this.errorLogs.get(unitId) ?? []).map((e) => structuredClone(e));
    }

    /**
     * What a unit sends, now and after it was replaced by an update. Starts with the latest values of
     * the run that goes on, and never with those of an earlier one: whoever follows a newer version may
     * not understand them, or may be allowed to send them on without asking. Ends when the program
     * ends by itself.
     */
    output$(unitId: string): Observable<unknown> {
        return this.outputOf(unitId).pipe(
            switchMap((output: Observable<unknown> | null) => (output ?? NEVER).pipe(materialize())),
            dematerialize(),
        );
    }

    private outputOf(unitId: string): BehaviorSubject<ReplaySubject<unknown> | null> {
        let output = this.outputs.get(unitId);
        if (!output) {
            output = new BehaviorSubject<ReplaySubject<unknown> | null>(null);
            this.outputs.set(unitId, output);
        }
        return output;
    }

    /** Drops what the program of a removed unit told the user. Another unit may get the ID later. */
    forgetMessages(unitId: string): void {
        this.errorLogs.delete(unitId);
        this.notifications = this.notifications.filter((n) => n.unit_id !== unitId);
    }

    onNotification(listener: NotificationListener): () => void {
        this.notificationListeners.add(listener);
        return () => {
            this.notificationListeners.delete(listener);
        };
    }

    start(unitId: string, bundledCode: string): void {
        const unit = this.gate.getUnit(unitId);
        if (unit?.active?.manifest.runs !== "background") {
            throw new Error(`"${unitId}" has no approved version that runs in the background`);
        }
        if (this.workers.has(unitId)) {
            throw new Error(`"${unitId}" is already running`);
        }

        const session = this.gate.openSession(unitId);
        const bundleDir = path.join(os.tmpdir(), "wyco-workers");
        fs.mkdirSync(bundleDir, { recursive: true });
        const bundlePath = path.join(bundleDir, `${unitId}_${crypto.randomUUID()}.mjs`);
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
            unitId,
            sessionId: session.id,
            slot: unit.slot,
            output: new ReplaySubject(KEPT_VALUES),
            proc,
            bundlePath,
            activeRequests: new Map(),
            stopped: false,
        };
        this.workers.set(unitId, worker);
        this.outputOf(unitId).next(worker.output);
        unit.lifecycle = "running";
        this.programChanges.next(unitId);

        const sendToWorker = (frame: DaemonFrame) => {
            if (worker.stopped || !proc.stdin.writable) return;
            proc.stdin.write(encodeFrame(frame));
        };

        proc.stdout.on("data", lineReader((line) => void this.handleWorkerLine(worker, line, sendToWorker)));

        proc.stderr.on("data", (chunk: Buffer) => {
            const msg = chunk.toString("utf8").trim();
            if (msg.length > 0) {
                this.recordError(unitId, "stderr", msg);
            }
        });

        // A write to a program that just ended must not take the daemon down
        proc.stdin.on("error", () => {});
        proc.on("error", (err) => this.recordError(unitId, "stderr", `Deno could not start: ${err.message}`));

        // Not "exit": the last lines it wrote may still be unread then
        proc.on("close", (code) => {
            this.cleanupWorkerState(worker);
            const currentUnit = this.gate.getUnit(unitId);
            // A program that was slow to stop may already have a successor
            if (currentUnit?.slot === worker.slot && !this.workers.has(unitId)) {
                currentUnit.lifecycle = worker.stopped || code === 0 ? "stopped" : "errored";
            }
            if (!worker.stopped) {
                this.ended.next(unitId);
                if (code === 0) {
                    worker.output.complete();
                } else {
                    worker.output.error(new Error(`"${unitId}" stopped because of an error in its code`));
                }
            }
            this.programChanges.next(unitId);
        });
    }

    async stop(unitId: string): Promise<void> {
        const worker = this.workers.get(unitId);
        if (!worker) return;
        worker.stopped = true;
        this.gate.endSession(worker.sessionId);
        // Those who follow it wait for the next run
        this.outputOf(unitId).next(null);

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
        const unit = this.gate.getUnit(unitId);
        if (unit?.slot === worker.slot) {
            unit.lifecycle = "stopped";
        }
    }

    async shutdown(): Promise<void> {
        const ids = [...this.workers.keys()];
        await Promise.all(ids.map((id) => this.stop(id)));
    }

    private cleanupWorkerState(worker: RunningWorker): void {
        for (const request of worker.activeRequests.values()) {
            request.unsubscribe();
        }
        worker.activeRequests.clear();
        this.gate.endSession(worker.sessionId);
        if (this.workers.get(worker.unitId) === worker) {
            this.workers.delete(worker.unitId);
        }
        try {
            fs.rmSync(worker.bundlePath, { force: true });
        } catch {
            // ignore cleanup errors
        }
    }

    private recordError(
        unitId: string,
        source: GatedErrorEntry["source"],
        message: string,
    ): void {
        const list = this.errorLogs.get(unitId) ?? [];
        list.push({ unit_id: unitId, source, message, at: Date.now() });
        if (list.length > 100) list.shift();
        this.errorLogs.set(unitId, list);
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
                worker.unitId,
                "protocol",
                `Invalid message from the program: ${err instanceof Error ? err.message : String(err)}`,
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
                const { ok, errors } = this.gate.checkOutput(worker.unitId, frame.value);
                if (ok) {
                    worker.output.next(frame.value);
                } else {
                    this.recordError(worker.unitId, "output_validation", errors.join("; "));
                }
                return;
            }

            case "notify": {
                const decision = this.gate.checkNotify(
                    worker.unitId,
                    frame.level,
                );
                if (!decision.allowed) {
                    return;
                }
                const notif: UnitNotification = {
                    id: crypto.randomUUID(),
                    unit_id: worker.unitId,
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

                const res = this.gate.callAsUnit({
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
                        console.error(`wyco: ${worker.unitId}: ${frame.capability_id} failed: ${detail}`);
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
        }
    }
}

/** Tells a program why its call did not run. */
function refusalFrames(req_id: string, refusal: UnitCallRefusal): DaemonFrame[] {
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
