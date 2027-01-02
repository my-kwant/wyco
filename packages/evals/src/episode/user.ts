import type { ApprovalKind, DaemonFrame } from "@wyco/core";
import { takesControl, type ReportedPress } from "@wyco/core/shell";
import { codeInUse, type Browser, type WycoGate } from "@wyco/daemon";
import { catchError, concat, finalize, from, map, of, switchMap, type Observable } from "rxjs";
import { openView, type OpenView } from "./screen.js";

export interface Question {
    /** "units" is one decision, about all that belong together. */
    kind: "units" | "release" | ApprovalKind;
    /** The units or the capability that it is about. */
    about: string;
    answer: "yes" | "no";
    /** The user has to type a name instead of clicking. */
    typed?: boolean;
}

export interface UserHabits {
    /** Keeps a program running that no view starts. The shell offers that with the approval. */
    switchOn?: (unitId: string) => Promise<unknown>;
    /** Whether they let the agent have private data of this level. By default, they never do. */
    releases?: (capabilityId: string, tier: string) => boolean;
    /** What they turn off in an approval wherever they can, by ID. */
    turnsOff?: readonly string[];
    /** What they decline an update for, by ID, and say so. */
    declines?: readonly string[];
}

/**
 * Stands in for the user in the shell. They allow every unit and every change, unless their habits say
 * otherwise. All that they were asked is written down.
 */
export class User {
    readonly questions: Question[] = [];
    /** One look at the shell at a time, as a view can ask while the user decides something else. */
    private turn: Promise<void> = Promise.resolve();

    constructor(
        private readonly gate: WycoGate,
        private readonly habits: UserHabits = {},
    ) {}

    /** Answers whatever is waiting. */
    decide(): Promise<void> {
        this.turn = this.turn.then(() => this.decideAll());
        return this.turn;
    }

    /** The views that can be opened now. */
    approvedViews(): string[] {
        const units = this.gate.listUnits();
        return units.filter(({ active, slot }) => active?.manifest.runs === "screen" && slot.current).map(({ id }) => id);
    }

    async openView(browser: Browser, unitId: string): Promise<OpenView> {
        const { input, slot } = this.gate.getUnit(unitId)!;
        const { calls } = this.gate;
        const { id: sessionId } = calls.openSession(unitId, slot.current!.key);
        /** How many calls in the view wait for a turn with `takeControl()`. */
        let controls = 0;
        const view = await openView(browser, {
            bundle: codeInUse(slot)!.bundle,
            input,
            answer: ({ req_id, capability_id, input }, press) => {
                const answer$ = this.call(req_id, { sessionId, capabilityId: capability_id, input, press });
                if (!takesControl(capability_id)) {
                    return answer$;
                }
                controls++;
                return answer$.pipe(finalize(() => controls--));
            },
        });
        return {
            text: view.text,
            press: async (label) => {
                const press = await view.press(label);
                if (press && controls > 0) {
                    calls.pressIn(sessionId, press);
                }
                return press;
            },
            close: async () => {
                await view.close();
                calls.endSession(sessionId);
            },
        };
    }

    /**
     * Opens every approved view, and reads what it shows. `press` is asked once a view is ready: the button
     * that the user presses there first, if any.
     */
    async readScreen(browser: Browser, press: () => RegExp | undefined): Promise<string[]> {
        const texts: string[] = [];
        for (const unitId of this.approvedViews()) {
            const view = await this.openView(browser, unitId);
            try {
                let text = await view.text();
                const button = press();
                if (button) {
                    await view.press(button);
                    text = await view.text();
                }
                texts.push(text);
            } finally {
                await view.close();
            }
        }
        return texts;
    }

    private async decideAll(): Promise<void> {
        for (const { id } of this.gate.listUnits()) {
            const together = this.gate.updatesWith(id);
            if (together.length === 0) {
                continue;
            }
            const unwanted = this.proposedUses(together, (used) => this.habits.declines?.includes(used));
            const isDeclined = Object.values(unwanted).some((ids) => ids.length > 0);
            this.questions.push({ kind: "units", about: together.join(", "), answer: isDeclined ? "no" : "yes" });
            if (isDeclined) {
                this.gate.declineUpdate(id, undefined, unwanted);
                continue;
            }
            const turnedOff = this.proposedUses(together, (used, isOptional) => isOptional && this.habits.turnsOff?.includes(used));
            this.gate.approveUnit(id, undefined, { turnedOff });
            await this.switchOnUnused(together);
        }

        for (const { id, kind, status, required, target, disclosure_tier_id: tier = "" } of this.gate.approvals.list()) {
            if (status === "awaiting_release") {
                const isReleased = this.habits.releases?.(target, tier) ?? false;
                this.questions.push({ kind: "release", about: target, answer: isReleased ? "yes" : "no" });
                await this.gate.decideRequest(id, "release", isReleased ? "approve" : "decline");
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

    /** What the waiting updates of these units use, if it fits, by unit ID. */
    private proposedUses(
        unitIds: string[],
        fits: (usedId: string, isOptional: boolean) => boolean | undefined,
    ): Record<string, string[]> {
        const usesOf = (id: string) => Object.entries(this.gate.getUnit(id)!.waiting!.revision.submitted.manifest.uses);
        return Object.fromEntries(
            unitIds.map((id) => [id, usesOf(id).flatMap(([used, { optional = false }]) => (fits(used, optional) ? [used] : []))]),
        );
    }

    private async switchOnUnused(unitIds: string[]): Promise<void> {
        const manifests = unitIds.map((id) => this.gate.getUnit(id)!.active!.manifest);
        const isUsed = (id: string) => manifests.some(({ uses }) => uses[id]);
        const unused = unitIds.filter((id, i) => manifests[i].runs === "background" && !isUsed(id));
        await Promise.all(unused.map((id) => this.habits.switchOn?.(id)));
    }

    private call(
        req_id: string,
        params: {
            sessionId: string;
            capabilityId: string;
            input: unknown;
            confirmationId?: string;
            press?: ReportedPress;
        },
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
