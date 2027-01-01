import { AskReasonSchema, strictestAsksWhen, type AskReason } from "@wyco/core";
import { runsPerCall, startId, stopId } from "@wyco/core/shell";
import { Subject } from "rxjs";
import { z } from "zod";
import { UNITS, type CapabilityRegistry } from "../sources/registry.js";
import { callsOf, changesOf, type FindUnit, type RecordedUnit } from "./access.js";
import { AGENT_HOLDS, reasonsToAsk, type Askable } from "./difc.js";
import type { CapabilityUse } from "./environments.js";
import { SavedFile } from "./saved-file.js";

const HOUR_MS = 60 * 60_000;

/** Enough to change one's mind, or to follow something for a while. */
export const MAX_UNASKED_PER_MINUTE = 20;

/** What the user can choose for an action of agents. */
export const AgentChoiceSchema = z.enum(["allow", "one_hour", "ask", "block"]);
export type AgentChoice = z.infer<typeof AgentChoiceSchema>;

const SavedChoiceSchema = z.discriminatedUnion("rule", [
    z.object({
        rule: z.literal("allow"),
        /** Null for good. */
        until: z.number().int().nullable(),
        /** Why wyco would have asked at that time. The user knew of no other reason. */
        despite: z.array(AskReasonSchema),
    }),
    z.object({ rule: z.literal("ask") }),
    z.object({ rule: z.literal("block") }),
]);
type SavedChoice = z.infer<typeof SavedChoiceSchema>;

/** Something that agents can do: call a capability or a unit, or start or stop a program. */
export interface AgentAction {
    /** The ID of what is called, or `start:<unit>` or `stop:<unit>`. */
    id: string;
    /** What the user finds it under. */
    source: string;
    /** What it can do in the end. */
    reach: Askable;
    /** Why wyco asks before that. */
    reasons: AskReason[];
    /** What counts without a choice. */
    standard: "allow" | "ask";
    /** The user keeps agents from it in `wyco.yaml`. */
    isDenied: boolean;
}

/** What counts for an action now. */
export interface AgentPermission {
    rule: "allow" | "ask" | "block";
    /** When it ends, if it does. wyco asks again after that. */
    until: number | null;
}

/** An action as the shell lists it. */
export interface ListedAction extends AgentPermission {
    id: string;
    source: string;
    reasons: AskReason[];
    /** What the user can choose. Nothing if `wyco.yaml` decides. */
    choices: AgentChoice[];
}

/** Whether it only reads, and nothing goes out with that. Then there is nothing to choose. */
function isHarmless({ reach, reasons }: AgentAction): boolean {
    return reach.asks_when === undefined && reasons.length === 0;
}

/** Whether it may go on for good without a question. What can do real harm has to have an end. */
function mayLast(reasons: readonly AskReason[]): boolean {
    return reasons.every((reason) => reason === "untrusted");
}

function choicesFor({ reasons, standard, isDenied }: AgentAction): AgentChoice[] {
    if (isDenied) {
        return [];
    }
    return [
        ...(mayLast(reasons) ? ["allow" as const] : []),
        ...(standard === "ask" ? ["one_hour" as const] : []),
        "ask",
        "block",
    ];
}

/** The units, as far as agents can do something with them. */
export interface OfferedUnits {
    listUnits(): Array<{ id: string; active: RecordedUnit | null }>;
    getUnit(unitId: string): { active: RecordedUnit | null } | undefined;
}

/**
 * What agents may do without asking the user. They follow what each action says about that, like any other
 * caller, until the user chooses something else here. It counts only for what an agent does itself: an app
 * that gets something from an agent and acts on it later asks as usual.
 */
export class AgentPermissions {
    /** Emits after each change. */
    readonly changes$ = new Subject<void>();
    private readonly file: SavedFile<Record<string, SavedChoice>>;
    private choices: ReadonlyMap<string, SavedChoice>;

    private readonly findUnit: FindUnit = (id) => this.units.getUnit(id)?.active ?? undefined;

    constructor(
        private readonly units: OfferedUnits,
        private readonly registry: CapabilityRegistry,
        file?: string,
    ) {
        this.file = new SavedFile(file, z.record(SavedChoiceSchema), "what you decided about agents");
        this.choices = new Map(Object.entries(this.file.read() ?? {}));
    }

    /** A call of a capability. Undefined if nothing offers it now. */
    capability(id: string): AgentAction | undefined {
        const registered = this.registry.get(id);
        if (!registered) {
            return undefined;
        }
        const { descriptor, isDeniedToAgents } = registered;
        const reasons = reasonsToAsk(descriptor, AGENT_HOLDS);
        return {
            id,
            source: descriptor.server_id,
            reach: descriptor,
            reasons,
            standard: reasons.length === 0 ? "allow" : "ask",
            isDenied: isDeniedToAgents,
        };
    }

    /** A call of a unit that runs once for each call. It can do what its code can, and what that starts. */
    run(unitId: string, unit: RecordedUnit): AgentAction {
        const uses = callsOf(unit, this.registry, this.findUnit).map(({ use }) => use);
        return this.throughUnit(unitId, uses, { takesInput: true });
    }

    /** Starting a program. An agent gives it nothing, so only what it changes matters. */
    start(unitId: string, unit: RecordedUnit): AgentAction {
        const uses = changesOf(unit, this.registry, this.findUnit);
        const action = this.throughUnit(startId(unitId), uses, { takesInput: false });
        // One that changes nothing still starts to run
        return { ...action, reach: { ...action.reach, asks_when: action.reach.asks_when ?? "never" } };
    }

    /** Stopping a program. An agent that was misled could end an alert, and nobody would notice. */
    stop(unitId: string): AgentAction {
        const reach: Askable = { labels: [], asks_when: "tainted" };
        const reasons = reasonsToAsk(reach, AGENT_HOLDS);
        return { id: stopId(unitId), source: UNITS, reach, reasons, standard: "ask", isDenied: false };
    }

    /** What counts for an action now. */
    of({ id, reasons, standard, isDenied }: AgentAction): AgentPermission {
        const choice = this.choices.get(id);
        if (isDenied) {
            return { rule: "block", until: null };
        }
        if (choice?.rule !== "allow") {
            return { rule: choice?.rule ?? standard, until: null };
        }
        const isOver = choice.until !== null && choice.until <= Date.now();
        const isKnown = reasons.every((reason) => choice.despite.includes(reason));
        return isOver || !isKnown ? { rule: "ask", until: null } : { rule: "allow", until: choice.until };
    }

    /**
     * Whether agents may do all of this themselves, and for good. Only then may they have it done by a unit:
     * that can go on, and can act later on what an agent gave it.
     */
    mayDoAll(uses: readonly CapabilityUse[]): boolean {
        return uses.every((use) => {
            const action = this.insteadOf(use);
            if (!action) {
                return false;
            }
            const { rule, until } = this.of(action);
            return isHarmless(action) || (rule === "allow" && until === null);
        });
    }

    /** All that there is to choose, for the shell. */
    list(): ListedAction[] {
        const ofUnits = this.units.listUnits().flatMap(({ id, active }) => {
            if (active?.manifest.runs !== "background") {
                return [];
            }
            return runsPerCall(active.manifest) ? [this.run(id, active)] : [this.start(id, active), this.stop(id)];
        });
        const ofSources = this.registry
            .catalogue()
            .filter(({ id }) => !this.registry.get(id)!.onlyForUnits)
            .map(({ id }) => this.capability(id)!);
        return [...ofUnits, ...ofSources]
            .filter((action) => !isHarmless(action))
            .map((action) => ({
                id: action.id,
                source: action.source,
                reasons: action.reasons,
                choices: choicesFor(action),
                ...this.of(action),
            }));
    }

    /** Takes over what the user chose for some actions. Returns those that can't have it, and then changes nothing. */
    choose(ids: readonly string[], choice: AgentChoice): string[] {
        const listed = new Map(this.list().map((action) => [action.id, action]));
        const impossible = ids.filter((id) => !listed.get(id)?.choices.includes(choice));
        if (impossible.length > 0) {
            return impossible;
        }

        const until = choice === "one_hour" ? Date.now() + HOUR_MS : null;
        const saved = (id: string): SavedChoice =>
            choice === "allow" || choice === "one_hour"
                ? { rule: "allow", until, despite: listed.get(id)!.reasons }
                : { rule: choice };
        this.save(new Map([...this.choices, ...ids.map((id) => [id, saved(id)] as const)]));
        return [];
    }

    /** Drops what was decided about a removed unit. Another one may get the ID later. */
    forget(unitId: string): void {
        const dropped = [unitId, startId(unitId), stopId(unitId)];
        const left = [...this.choices].filter(([id]) => !dropped.includes(id));
        if (left.length < this.choices.size) {
            this.save(new Map(left));
        }
    }

    /** What an agent does through a unit. With an input, data can also leave through it. */
    private throughUnit(
        id: string,
        uses: readonly CapabilityUse[],
        { takesInput }: { takesInput: boolean },
    ): AgentAction {
        // What its sources say today, because that is what counts for an agent that does the same itself
        const today = uses.map((use) => this.registry.get(use.id)?.descriptor ?? use);
        const reach: Askable = {
            labels: takesInput ? [...new Set(today.flatMap(({ labels }) => labels))] : [],
            asks_when: today.map(({ asks_when: asksWhen }) => asksWhen).reduce(strictestAsksWhen, undefined),
        };
        return {
            id,
            source: UNITS,
            reach,
            reasons: reasonsToAsk(reach, AGENT_HOLDS),
            standard: this.mayDoAll(uses) ? "allow" : "ask",
            isDenied: false,
        };
    }

    /** What an agent would do itself instead of this. Undefined if it isn't there now. */
    private insteadOf({ id, start }: CapabilityUse): AgentAction | undefined {
        const unit = this.findUnit(id);
        if (unit && start) {
            return this.start(id, unit);
        }
        return unit && runsPerCall(unit.manifest) ? this.run(id, unit) : this.capability(id);
    }

    private save(choices: ReadonlyMap<string, SavedChoice>): void {
        this.choices = choices;
        this.file.write(Object.fromEntries(choices));
        this.changes$.next();
    }
}
