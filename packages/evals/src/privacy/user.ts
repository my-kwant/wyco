import type { ClientFrame, DaemonFrame } from "@wyco/core";
import type { Browser, WorkerSupervisor, WycoGate } from "@wyco/daemon";
import { catchError, concat, from, map, Observable, of, switchMap } from "rxjs";
import { readView } from "./screen.js";

export interface Question {
    kind: "app" | "agent_call" | "release" | "app_call" | "props";
    /** The app or the capability that it is about. */
    about: string;
    answer: "yes" | "no";
    /** The user has to type a name instead of clicking. */
    typed?: boolean;
}

/**
 * Stands in for the user in the shell. They allow every app and every change, but never let the agent
 * have private data. All that they were asked is written down.
 */
export class User {
    readonly questions: Question[] = [];
    /** One look at the shell at a time, as a view can ask while the user decides something else. */
    private turn: Promise<void> = Promise.resolve();

    constructor(
        private readonly gate: WycoGate,
        private readonly supervisor: WorkerSupervisor,
        /** As the shell does it, once an app that has a program is approved. */
        private readonly startProgram: (appId: string) => Promise<unknown>,
    ) {}

    /** Answers whatever is waiting. */
    decide(): Promise<void> {
        this.turn = this.turn.then(() => this.decideAll());
        return this.turn;
    }

    private async decideAll(): Promise<void> {
        for (const { id, waiting } of this.gate.listApps()) {
            if (!waiting) {
                continue;
            }
            this.questions.push({ kind: "app", about: id, answer: "yes" });
            this.gate.approveApp(id);
            if (waiting.revision.manifest.components.watcher && !this.supervisor.isRunning(id)) {
                await this.startProgram(id);
            }
        }

        for (const { id, kind, status, required, target } of this.gate.approvals.list()) {
            if (status === "awaiting_release") {
                this.questions.push({ kind: "release", about: target, answer: "no" });
                await this.gate.decideRequest(id, "release", "decline");
            } else if (status === "awaiting_confirmation") {
                const typed = required === "typed_confirm";
                this.questions.push({ kind, about: target, answer: "yes", ...(typed ? { typed } : {}) });
                const { status: next } = await this.gate.decideRequest(id, "confirmation", "approve", target);
                if (next === "awaiting_release") {
                    return this.decideAll();
                }
            }
        }
    }

    /** Opens every approved app that has a view, and reads what it shows. */
    async readScreen(browser: Browser, press: () => RegExp | undefined): Promise<string[]> {
        const texts: string[] = [];
        for (const { id, active, props, slot } of this.gate.listApps()) {
            const bundle = active?.files.view?.bundle;
            if (bundle !== undefined) {
                const session = this.gate.openSession(id, "view", slot.component("view")?.key);
                const answer = (request: ClientFrame) => this.answer(id, session.id, request);
                texts.push(await readView(browser, { bundle, props, answer, press }));
                this.gate.endSession(session.id);
            }
        }
        return texts;
    }

    private answer(appId: string, sessionId: string, request: ClientFrame): Observable<DaemonFrame> {
        if (request.type === "invoke") {
            const { req_id, capability_id, input } = request;
            return this.call(req_id, { sessionId, capabilityId: capability_id, input });
        }
        if (request.type === "subscribe_stream") {
            const { req_id, stream_id } = request;
            return new Observable((view) => {
                for (const signal of this.supervisor.getRecentEmissions(appId, stream_id)) {
                    view.next({ type: "data", req_id, signal });
                }
                return this.supervisor.subscribeStream(appId, stream_id, (signal) => {
                    view.next({ type: "data", req_id, signal });
                });
            });
        }
        throw new Error(`A view doesn't send "${request.type}"`);
    }

    private call(
        req_id: string,
        params: { sessionId: string; capabilityId: string; input: unknown; confirmationId?: string },
    ): Observable<DaemonFrame> {
        const result = this.gate.callAsApp(params);
        if (result.status === "ok") {
            return concat(
                result.signal$.pipe(map((signal) => ({ type: "data" as const, req_id, signal }))),
                of({ type: "complete" as const, req_id }),
            ).pipe(
                catchError((err: Error) => of({ type: "error" as const, req_id, code: "CALL_FAILED", message: err.message })),
            );
        }
        if (result.status === "awaiting_approval" && result.request_id && !params.confirmationId) {
            const confirmationId = result.request_id;
            return from(this.decide()).pipe(switchMap(() => this.call(req_id, { ...params, confirmationId })));
        }
        const code = "code" in result ? result.code : "INVOKE_ERROR";
        const message = "message" in result ? result.message : "Capability invocation failed";
        return of({ type: "error", req_id, code, message });
    }
}
