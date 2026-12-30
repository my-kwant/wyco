import type { DaemonFrame } from "@wyco/core";
import type { Browser, WycoGate } from "@wyco/daemon";
import { catchError, concat, from, map, of, switchMap, type Observable } from "rxjs";
import { readView } from "./screen.js";

export interface Question {
    /** "units" is one decision, about all that belong together. */
    kind: "units" | "agent_call" | "release" | "unit_call" | "input";
    /** The units or the capability that it is about. */
    about: string;
    answer: "yes" | "no";
    /** The user has to type a name instead of clicking. */
    typed?: boolean;
}

/**
 * Stands in for the user in the shell. They allow every unit and every change, but never let the agent
 * have private data. All that they were asked is written down.
 */
export class User {
    readonly questions: Question[] = [];
    /** One look at the shell at a time, as a view can ask while the user decides something else. */
    private turn: Promise<void> = Promise.resolve();

    constructor(
        private readonly gate: WycoGate,
        /** Keeps a program running that no view starts. The shell offers that with the approval. */
        private readonly switchOn: (unitId: string) => Promise<unknown>,
    ) {}

    /** Answers whatever is waiting. */
    decide(): Promise<void> {
        this.turn = this.turn.then(() => this.decideAll());
        return this.turn;
    }

    private async decideAll(): Promise<void> {
        for (const { id } of this.gate.listUnits()) {
            const together = this.gate.updatesWith(id);
            if (together.length > 0) {
                this.questions.push({ kind: "units", about: together.join(", "), answer: "yes" });
                this.gate.approveUnit(id);
                await this.switchOnUnused(together);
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

    private async switchOnUnused(unitIds: string[]): Promise<void> {
        const manifests = unitIds.map((id) => this.gate.getUnit(id)!.active!.manifest);
        const isUsed = (id: string) => manifests.some(({ uses }) => uses[id]);
        const unused = unitIds.filter((id, i) => manifests[i].runs === "background" && !isUsed(id));
        await Promise.all(unused.map(this.switchOn));
    }

    /** Opens every approved view, and reads what it shows. */
    async readScreen(browser: Browser, press: () => RegExp | undefined): Promise<string[]> {
        const texts: string[] = [];
        for (const { id, active, input, slot } of this.gate.listUnits()) {
            if (active?.manifest.runs === "screen" && slot.current) {
                const session = this.gate.calls.openSession(id, slot.current.key);
                const text = await readView(browser, {
                    bundle: active.code.bundle,
                    input,
                    answer: ({ req_id, capability_id, input }) =>
                        this.call(req_id, { sessionId: session.id, capabilityId: capability_id, input }),
                    press,
                });
                texts.push(text);
                this.gate.calls.endSession(session.id);
            }
        }
        return texts;
    }

    private call(
        req_id: string,
        params: { sessionId: string; capabilityId: string; input: unknown; confirmationId?: string },
    ): Observable<DaemonFrame> {
        const result = this.gate.calls.callAsUnit(params);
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
