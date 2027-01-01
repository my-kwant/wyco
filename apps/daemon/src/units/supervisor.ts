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
    type Signal,
} from "@wyco/core";
import {
    BehaviorSubject,
    EMPTY,
    NEVER,
    Observable,
    ReplaySubject,
    Subject,
    catchError,
    defer,
    dematerialize,
    distinctUntilChanged,
    finalize,
    materialize,
    of,
    switchMap,
    type Subscriber,
    type Subscription,
} from "rxjs";
import { UnitCallError } from "../gate/calls.js";
import type { WycoGate } from "../gate/gate.js";
import { originOf, type AgentStart, type Caller, type Session } from "./caller.js";
import type { SlotProvider } from "./slots.js";

export interface GatedErrorEntry {
    unit_id: string;
    source: "stderr" | "output_validation" | "protocol";
    message: string;
    at: number;
}

type WireStatus = Extract<DaemonFrame, { type: "status" }>["status"];

/** Receives what a program sends. */
type Output = Pick<Subscriber<unknown>, "next" | "error" | "complete">;

/** What went wrong, and the key of the version that it went wrong in. */
interface LoggedError {
    version: string | null;
    entry: GatedErrorEntry;
}

interface RunningWorker {
    unitId: string;
    /** The key of the version that the code is from. */
    version: string | null;
    /** For a run that belongs to one caller: the open view or program that it comes from in the end. */
    origin: Caller | null;
    /** What the program acts as. Ends when it is stopped or replaced. */
    sessionId: string;
    /** Another unit may have the ID by the time that this program has stopped. */
    slot: SlotProvider;
    output: Output;
    proc: ChildProcessWithoutNullStreams;
    bundlePath: string;
    activeRequests: Map<string, Subscription>;
    /** Ended by wyco, and not by itself. */
    stopped: boolean;
    /** Its process has ended. */
    isGone: boolean;
}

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

/** How many runs of their own the calls of one view or program can have at a time. Each is a process. */
const MAX_OWN_RUNS = 20;

/**
 * Runs units in the background, each in a Deno process without any access of its own
 * (`deno run --deny-all --no-remote --no-npm`), over `stdin`/`stdout` NDJSON IPC.
 * - Routes worker `invoke` frames through `WycoGate`.
 * - Checks worker `emit` frames against the unit's output, and passes them on to those who follow it.
 * - Asks the user before a call where wyco has to, if the program runs for an open view.
 * - Captures `stderr` in a Trusted-Shell-only gated error log.
 */
export class WorkerSupervisor {
    private readonly gate: WycoGate;
    private readonly denoBin: string;
    /** The runs that all share, by unit ID. */
    private readonly workers = new Map<string, RunningWorker>();
    /** The runs that belong to one caller each. */
    private readonly ownRuns = new Set<RunningWorker>();
    /** The output of the latest run of each unit. */
    private readonly outputs = new Map<string, BehaviorSubject<ReplaySubject<unknown> | null>>();
    private readonly errorLogs = new Map<string, LoggedError[]>();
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

    /** Whether there is a run that all share. */
    isRunning(unitId: string): boolean {
        return this.workers.has(unitId);
    }

    /** Whether there is a run of any kind. */
    hasRuns(unitId: string): boolean {
        return this.isRunning(unitId) || [...this.ownRuns].some((worker) => worker.unitId === unitId);
    }

    /**
     * What went wrong in the version in use. An update may have fixed what went wrong before it. For the
     * Trusted Shell only, and never returned to an agent by itself.
     */
    getGatedErrors(unitId: string): GatedErrorEntry[] {
        const current = this.gate.getUnit(unitId)?.slot.current;
        return (this.errorLogs.get(unitId) ?? [])
            // While a unit is paused, no version is in use
            .filter(({ version }) => !current || version === current.key)
            .map(({ entry }) => ({ ...entry }));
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

    /** The same for those who only look: null while there is no run, whatever became of the last one. */
    whileRunning$(unitId: string): Observable<unknown> {
        return this.outputOf(unitId).pipe(
            distinctUntilChanged(),
            switchMap((output: Observable<unknown> | null) => output?.pipe(catchError(() => EMPTY)) ?? of(null)),
        );
    }

    /** Drops the errors of a removed unit. Another one may get the ID later. */
    forgetErrorsOf(unitId: string): void {
        this.errorLogs.delete(unitId);
    }

    /** Starts the run that all share. `agentStart` is set if an agent switched it on. */
    start(unitId: string, bundledCode: string, agentStart?: AgentStart): void {
        const unit = this.gate.getUnit(unitId);
        if (unit?.active?.manifest.runs !== "background") {
            throw new Error(`"${unitId}" has no approved version that runs in the background`);
        }
        if (this.workers.has(unitId)) {
            throw new Error(`"${unitId}" is already running`);
        }

        const output = new ReplaySubject<unknown>(KEPT_VALUES);
        const session = this.gate.calls.openSession(unitId, undefined, undefined, agentStart);
        const worker = this.launch(unit.slot, bundledCode, session, output);
        this.workers.set(unitId, worker);
        this.outputOf(unitId).next(output);
        unit.lifecycle = "running";
        this.programChanges.next(unitId);

        worker.proc.on("close", (code) => {
            const currentUnit = this.gate.getUnit(unitId);
            // A program that was slow to stop may already have a successor
            if (!this.workers.has(unitId)) {
                this.outputOf(unitId).next(null);
                if (currentUnit?.slot === worker.slot) {
                    currentUnit.lifecycle = worker.stopped || code === 0 ? "stopped" : "errored";
                }
            }
            if (!worker.stopped) {
                this.ended.next(unitId);
            }
        });
    }

    /**
     * What a unit sends to one caller, in a run of its own. That starts when this is subscribed to, and is
     * stopped when nobody listens any more. `key` names the version that the code is from.
     */
    run$(slot: SlotProvider, code: { key: string; bundle: string }, input: unknown, caller?: Caller): Observable<unknown> {
        return new Observable((subscriber) => {
            const origin = caller ? originOf(caller) : null;
            // Those that an agent starts count for each unit, or the runs of one that reads private data
            // could tell the agent something by using up the places of another
            const others = [...this.ownRuns].filter((worker) =>
                origin ? worker.origin?.id === origin.id : !worker.origin && worker.unitId === slot.unitId,
            );
            if (others.length >= MAX_OWN_RUNS) {
                const who = origin ? `"${origin.unitId}"` : "The agent";
                throw new UnitCallError(
                    "TOO_MANY_RUNS",
                    `${who} has ${MAX_OWN_RUNS} units running at once, which is the most. End one first`,
                );
            }

            const session = this.gate.calls.openSession(slot.unitId, code.key, caller);
            const worker = this.launch(slot, code.bundle, session, subscriber, { origin, input });
            this.ownRuns.add(worker);
            this.programChanges.next(slot.unitId);
            return () => void this.end(worker);
        });
    }

    /** Stops the run that all share. */
    async stop(unitId: string): Promise<void> {
        const worker = this.workers.get(unitId);
        if (!worker) {
            return;
        }
        // Those who follow it wait for the next run
        this.outputOf(unitId).next(null);
        await this.end(worker);
        this.gate.calls.blocked.forget(unitId);

        const unit = this.gate.getUnit(unitId);
        if (unit?.slot === worker.slot) {
            unit.lifecycle = "stopped";
        }
    }

    async shutdown(): Promise<void> {
        const shared = [...this.workers.keys()].map((id) => this.stop(id));
        await Promise.all([...shared, ...[...this.ownRuns].map((worker) => this.end(worker))]);
    }

    private outputOf(unitId: string): BehaviorSubject<ReplaySubject<unknown> | null> {
        let output = this.outputs.get(unitId);
        if (!output) {
            output = new BehaviorSubject<ReplaySubject<unknown> | null>(null);
            this.outputs.set(unitId, output);
        }
        return output;
    }

    private launch(
        slot: SlotProvider,
        bundledCode: string,
        session: Session,
        output: Output,
        { origin = null, input }: { origin?: Caller | null; input?: unknown } = {},
    ): RunningWorker {
        const { unitId } = slot;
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
            version: slot.current?.key ?? null,
            origin,
            sessionId: session.id,
            slot,
            output,
            proc,
            bundlePath,
            activeRequests: new Map(),
            stopped: false,
            isGone: false,
        };
        const sendToWorker = (frame: DaemonFrame) => {
            if (worker.stopped || !proc.stdin.writable) {
                return;
            }
            proc.stdin.write(encodeFrame(frame));
        };

        // Not as an argument, nor in a file: other programs of the user could read it there
        sendToWorker({ type: "start", input });

        proc.stdout.on("data", lineReader((line) => void this.handleWorkerLine(worker, line, sendToWorker)));

        proc.stderr.on("data", (chunk: Buffer) => {
            const msg = chunk.toString("utf8").trim();
            if (msg.length > 0) {
                this.recordError(worker, "stderr", msg);
            }
        });

        // A write to a program that just ended must not take the daemon down
        proc.stdin.on("error", () => {});
        proc.on("error", (err) => this.recordError(worker, "stderr", `Deno could not start: ${err.message}`));

        // Not "exit": the last lines it wrote may still be unread then
        proc.on("close", (code) => {
            this.cleanupWorkerState(worker);
            if (!worker.stopped && code === 0) {
                output.complete();
            } else if (!worker.stopped) {
                output.error(new UnitCallError("UNIT_FAILED", `"${unitId}" stopped because of an error in its code`));
            }
            this.programChanges.next(unitId);
        });
        return worker;
    }

    /** Nothing that a program does counts from now on. Resolves once it is gone. */
    private async end(worker: RunningWorker): Promise<void> {
        worker.stopped = true;
        this.releaseRequests(worker);
        if (worker.isGone) {
            return;
        }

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
    }

    private releaseRequests(worker: RunningWorker): void {
        this.gate.calls.endSession(worker.sessionId);
        for (const request of worker.activeRequests.values()) {
            request.unsubscribe();
        }
        worker.activeRequests.clear();
    }

    private cleanupWorkerState(worker: RunningWorker): void {
        worker.isGone = true;
        this.releaseRequests(worker);
        this.ownRuns.delete(worker);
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
        { unitId, version }: RunningWorker,
        source: GatedErrorEntry["source"],
        message: string,
    ): void {
        const list = this.errorLogs.get(unitId) ?? [];
        list.push({ version, entry: { unit_id: unitId, source, message, at: Date.now() } });
        if (list.length > 100) {
            list.shift();
        }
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
                worker,
                "protocol",
                `Invalid message from the program: ${err instanceof Error ? err.message : String(err)}`,
            );
            return;
        }

        // Replaced or stopped, and about to be ended: nothing it still says counts
        if (!this.gate.calls.callerOf(worker.sessionId)) {
            return;
        }

        switch (frame.type) {
            case "cancel": {
                worker.activeRequests.get(frame.req_id)?.unsubscribe();
                worker.activeRequests.delete(frame.req_id);
                return;
            }

            case "emit": {
                const { ok, errors } = this.gate.calls.checkOutput(worker.unitId, frame.value);
                if (ok) {
                    worker.output.next(frame.value);
                } else {
                    this.recordError(worker, "output_validation", errors.join("; "));
                }
                return;
            }

            case "invoke": {
                const { req_id, capability_id: capabilityId } = frame;
                const tell = (status: WireStatus) => sendToWorker({ type: "status", req_id, status });
                tell("pending");
                const request = this.callFor(worker, frame, tell).subscribe({
                    next: (signal) => sendToWorker({ type: "data", req_id, signal }),
                    complete: () => sendToWorker({ type: "complete", req_id }),
                    error: (err) => {
                        if (err instanceof UnitCallError) {
                            sendToWorker({ type: "error", req_id, code: err.code, message: err.message });
                            return;
                        }
                        const isStream = this.gate.registry.get(capabilityId)?.descriptor.shape === "stream";
                        const detail = err instanceof Error ? err.message : String(err);
                        console.error(`wyco: ${worker.unitId}: ${capabilityId} failed: ${detail}`);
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

    /** Makes a call for a program. If the user has to be asked, it waits for their answer. */
    private callFor(
        worker: RunningWorker,
        call: { capability_id: string; input?: unknown },
        tell: (status: WireStatus) => void,
        confirmationId?: string,
    ): Observable<Signal<unknown>> {
        return defer(() => {
            const res = this.gate.calls.callAsUnit({
                sessionId: worker.sessionId,
                capabilityId: call.capability_id,
                input: call.input,
                confirmationId,
            });
            if (res.status === "error") {
                throw new UnitCallError(res.code, res.message);
            }
            tell(res.status === "ok" ? "live" : res.status);
            if (res.status === "ok") {
                return res.signal$;
            }
            if (res.status === "rate_limited") {
                throw new UnitCallError(res.code, res.message);
            }

            const { request_id: requestId, required_confirmation: required } = res;
            if (!requestId) {
                throw new UnitCallError("APPROVAL_REQUIRED", `Confirmation required: ${required}`);
            }
            const { approvals } = this.gate;
            return approvals.answer$(requestId).pipe(
                switchMap((isAllowed) => {
                    if (!isAllowed) {
                        throw new UnitCallError("USER_DENIED", "The user didn't allow this");
                    }
                    return this.callFor(worker, call, tell, requestId);
                }),
                // The program may stop waiting before they answer
                finalize(() => approvals.withdraw(({ id }) => id === requestId)),
            );
        });
    }
}
