import crypto from "node:crypto";
import { Observable, Subject, distinctUntilChanged, map, merge, startWith, type Subscriber } from "rxjs";
import { z } from "zod";
import { nextMoment, usesOf, type Caller, type Press, type Use } from "../units/caller.js";
import type { DeviceChoices, Lock, Priority } from "./device-choices.js";

/** Something that apps would only overwrite for each other, such as a light. Its source does the work. */
export interface Device {
    /** What the user calls it, such as "the light". */
    readonly name: string;
    /** How it is set, with all that `restore` needs. */
    save(): Promise<unknown>;
    restore(saved: unknown): Promise<unknown>;
}

/** It appears within wyco's own sentences. */
export const DeviceNameSchema = z.string().trim().min(1).max(40);

/** What the user can say to a run that wants what another one has. */
export const HandoverSchema = z.enum(["no", "until_done", "one_hour", "always"]);
export type Handover = z.infer<typeof HandoverSchema>;

const ONE_HOUR_MS = 60 * 60_000;
/** Not all at once, because timers stand still while the computer sleeps. */
const LONGEST_WAIT_MS = 30_000;
/** Apps wait while the device is saved or restored, so the user should soon hear why. */
const SLOW_MS = 2000;

/** What the shell shows of a device. */
export interface DeviceStatus {
    source: string;
    name: string;
    /**
     * The apps that use it, without those that have ended. The first one is in control, and the others go on in
     * this order. `unit_id` is null for what an agent changed without a unit. Empty while the device is locked.
     */
    stack: Array<{ id: string; unit_id: string | null; until: number | null }>;
    /** The runs that the user still has to answer about. */
    asking: Question[];
    /**
     * The units that are refused without a question, because the user dropped them. While the device is locked,
     * all that use it or try to.
     */
    refused: string[];
    /** Set while the user has locked it. */
    locked: Lock | null;
    /** Why it doesn't respond, as far as wyco knows. Null once it did again. */
    problem: string | null;
    priorities: readonly Priority[];
}

interface Question {
    readonly id: string;
    readonly unit_id: string;
    readonly since: number;
}

/** One place in the stack of those that use the device. */
interface Place {
    readonly id: string;
    /** Null for what an agent changed without a unit. */
    readonly unitId: string | null;
    /** An agent made this change with a single call. So it stays, although nothing runs for it any more. */
    readonly isByAgent: boolean;
    /** An open view or a program. Null once it ended. The next run of the unit gets the place. */
    run: Caller | null;
    /** Set if the user pressed something in `run` to use this program. The place ends with that use. */
    readonly program: Caller | null;
    /** For telling whether the user pressed something later. */
    readonly since: number;
    /** The user pressed something for this, so only what the view uses since then may change the device too. */
    readonly isPressed: boolean;
    /** What the user set here stays after the app has ended, unless another one goes on. */
    readonly stays: boolean;
    /** How the device was before, to go back to. Null if it stays as it is. */
    before: Promise<unknown> | null;
    /** Until when, if the user lent the device for a time. */
    readonly until: number | null;
    /** The programs that changed the device for this one, or for one that was above it, by ID. */
    readonly helpers: Map<string, Caller>;
    /** The run is done with the device, or has a later place. */
    isDone: boolean;
}

/** Notes the programs that worked for other places, which have gone, or are about to. */
function takeOver({ helpers }: Place, places: Place[]): void {
    for (const helper of places.flatMap(helpersOf)) {
        helpers.set(helper.id, helper);
    }
}

function helpersOf({ program, helpers }: Place): Caller[] {
    return [...helpers.values(), ...(program ? [program] : [])];
}

/** Why a run gets on top, if not because nobody else has the device. */
interface Reason {
    press?: Press | null;
    program?: Caller | null;
    until?: number | null;
}

/** A run that wants the device, with `takeControl()`. */
interface Listener {
    readonly run: Caller;
    readonly subscriber: Subscriber<boolean>;
    /** What it was told last. */
    isInControl: boolean;
}

/**
 * Lets one run at a time change a device. Those that use it are a stack, and the last one is in control:
 * - The first run that makes a change has it. Everything that it uses meanwhile may change the device as well.
 * - A view in which the user presses something goes on top at once. So does a program that an agent starts.
 * - What an agent changes with a single call stays on top, although nothing runs for it any more.
 * - Any other run is refused, and wyco asks the user. It goes on top if they agree, until it is done. Otherwise
 *   it goes to the bottom, waits until all others are done, and isn't asked about again.
 * - Once a run ends, or says that it is done, the next one goes on, with the device as that one had left it.
 * - The user can drop the runs above another one, or all of them. Those stay out until the user presses
 *   something there, or they start again.
 * - Nobody has it for as long as the user has locked it. Only what they press or allow counts then.
 *
 * This is about whose turn it is. What a unit may do at all is up to its approval, and nothing here adds to
 * that.
 */
export class DeviceControl {
    private readonly changed = new Subject<void>();
    /** Emits whenever `status` may have changed. */
    readonly changes$: Observable<void>;

    /** The last place is on top. */
    private places: Place[] = [];
    /** What the user is asked, by the ID of the run. */
    private readonly questions = new Map<string, Question & { run: Caller }>();
    /** The runs that the user said "not now" to. Once is enough for each. */
    private readonly declined = new Set<string>();
    /** The runs that the user dropped. They get no new place by themselves. */
    private readonly dropped = new Map<string, Caller>();
    /** The runs that were refused since the user locked the device. */
    private readonly lockedOut = new Map<string, Caller>();
    private listeners: Listener[] = [];
    /** The runs whose end this waits for. */
    private readonly watched = new Set<string>();
    /**
     * When the user last decided who has the device, in whatever way. What they pressed before that doesn't
     * count any more.
     */
    private lastDecision = -Infinity;
    /** For the end of what the user decided for a time. */
    private timer?: NodeJS.Timeout;
    /** Saving and restoring, one after the other. */
    private work: Promise<unknown> = Promise.resolve();
    /** Why the device didn't respond the last time. */
    private problem: string | null = null;

    constructor(
        readonly source: string,
        private readonly device: Device,
        private readonly choices: DeviceChoices,
    ) {
        this.changes$ = merge(this.changed, choices.changes$);
        this.settle();
    }

    get name(): string {
        return this.device.name;
    }

    get locked(): Lock | null {
        return this.choices.of(this.source).locked;
    }

    status(): DeviceStatus {
        const { source, name, locked } = this;
        const isFirst = (place: Place, i: number, all: Place[]) =>
            all.findIndex(({ run }) => run?.id === place.run?.id) === i;
        const shown = this.places.filter((place) => !this.isOver(place)).reverse().filter(isFirst);
        return {
            source,
            name,
            stack: locked ? [] : shown.map(({ id, unitId, until }) => ({ id, unit_id: unitId, until })),
            asking: [...this.questions.values()].map(({ id, unit_id, since }) => ({ id, unit_id, since })),
            refused: this.refusedUnits(),
            locked,
            problem: this.problem,
            priorities: this.choices.of(source).priorities,
        };
    }

    /**
     * Whether a change by a run may go ahead. `press` is what the user pressed for it, if anything. Without a
     * run the call is by an agent.
     */
    admit(run: Caller | undefined, press: Press | null): boolean {
        if (!run) {
            return this.admitAgent(press);
        }
        if (press && this.counts(press)) {
            this.take(run, press);
            return true;
        }
        // In spite of the lock, the rest of what one press set off still arrives
        return (this.locked !== null && press?.moment === this.lastDecision) || this.claim(run);
    }

    /** Sends whether a run is in control. Following this changes nothing for anyone. */
    inControl$(run: Caller): Observable<boolean> {
        return this.changes$.pipe(
            startWith(undefined),
            map(() => this.isInControl(run)),
            distinctUntilChanged(),
        );
    }

    /**
     * Sends the same, but following this asks for the device, or takes it if the user pressed something for
     * that, and leaving gives it back. A run needs it only to give the device back before its own end, or to
     * go on by itself once it gets it.
     */
    takeControl$(run: Caller, press: Press | null = null): Observable<boolean> {
        return new Observable((subscriber) => {
            const listener: Listener = { run, subscriber, isInControl: false };
            this.listeners.push(listener);
            subscriber.next(false);
            if (press && this.counts(press)) {
                this.take(run, press);
            } else {
                this.settle();
            }
            return () => {
                this.listeners = this.listeners.filter((other) => other !== listener);
                if (!run.ended.aborted && !this.isWantedBy(run)) {
                    this.giveBack(run);
                }
            };
        });
    }

    /** The user pressed something in a view. If that waits for the device, it gets it now. */
    press(run: Caller, press: Press): void {
        if (this.isWantedBy(run) && !this.isInControl(run) && this.counts(press)) {
            this.take(run, press);
        }
    }

    /** A run began or stopped to use another one, which may be in control through it. */
    review(): void {
        this.settle();
    }

    /** Whether a unit uses the device or wants to, and another one has it. Also while the user has locked it. */
    isWaitedForBy(unitId: string): boolean {
        const { stack, asking, refused } = this.status();
        const [first, ...others] = stack;
        const waiting = [...others, ...asking].map(({ unit_id }) => unit_id);
        return first?.unit_id !== unitId && [...waiting, ...refused].includes(unitId);
    }

    /** Resolves once a change can't be undone any more by what is still being saved or restored. */
    async ready(): Promise<void> {
        await this.work;
    }

    /** A change went through, so the device responds. */
    responded(): void {
        this.report(null);
    }

    /** What the user says to a run that wants the device. False if it doesn't any more. */
    answer(id: string, handover: Handover): boolean {
        const question = [...this.questions.values()].find((other) => other.id === id);
        if (!question) {
            return false;
        }
        const { run } = question;
        this.questions.delete(run.id);
        this.lastDecision = nextMoment();
        if (handover === "always" && this.top?.unitId) {
            this.choices.addPriority(this.source, { unit_id: run.unitId, over: this.top.unitId });
        }
        if (handover === "no") {
            this.declined.add(run.id);
            this.putAtBottom(run);
        } else {
            this.putOnTop(run, { until: handover === "one_hour" ? Date.now() + ONE_HOUR_MS : null });
        }
        this.settle();
        return true;
    }

    /** Drops all apps above this place. False if there are none, or if it is gone. */
    returnTo(id: string): boolean {
        const i = this.places.findIndex((place) => place.id === id && place !== this.top && !this.isOver(place));
        if (i < 0 || this.locked) {
            return false;
        }
        this.lastDecision = nextMoment();
        this.drop(this.cut(i + 1));
        this.settle();
        return true;
    }

    /** Drops all apps, also those that the user is asked about. The device is then as before the first one. */
    clear(): boolean {
        const [first] = this.places;
        if (!first || this.locked) {
            return false;
        }
        this.lastDecision = nextMoment();
        this.drop(this.places.splice(0));
        this.restore(first.before);
        this.questions.forEach(({ run }) => this.dropped.set(run.id, run));
        this.settle();
        return true;
    }

    dropPriority(priority: Priority): void {
        this.choices.dropPriority(this.source, priority);
    }

    /** The device stays as it is now. No run gets it before `until`, or before `unlock`. */
    lock(until: number | null): void {
        this.lastDecision = nextMoment();
        for (const place of this.places) {
            place.before = null;
        }
        this.choices.setLock(this.source, { until });
        this.settle();
    }

    unlock(): void {
        this.endLock();
        this.settle();
    }

    /** For when wyco stops: takes the device from all runs, and waits until it is as it was. */
    async close(): Promise<void> {
        clearTimeout(this.timer);
        this.listeners = [];
        this.cut(0);
        await this.work;
    }

    private get top(): Place | undefined {
        return this.places.at(-1);
    }

    /** An app only keeps its place for as long as it uses the program that this was for. */
    private isDone({ isDone, run, program }: Place): boolean {
        return isDone || (program !== null && !usesOf(program).some(({ by }) => by.id === run?.id));
    }

    private isOver(place: Place): boolean {
        return this.isDone(place) || (!place.run && !place.isByAgent);
    }

    /** Whether nothing came after this press that decides who has the device. */
    private counts({ moment, isUnasked }: Press): boolean {
        return moment > this.lastDecision && !(isUnasked && this.locked);
    }

    /** Whether a run has this place, or works for the one that has it. */
    private isPartOf(run: Caller, { run: holder, isPressed, since }: Place): boolean {
        const works = (use: Use) => use.by.id === holder?.id && (!isPressed || use.since > since);
        return run.id === holder?.id || usesOf(run).some(works);
    }

    private isInControl(run: Caller): boolean {
        return !this.locked && this.top !== undefined && this.isPartOf(run, this.top);
    }

    /** One that was dropped may still work for the app in control, because the user pressed something there. */
    private refusedUnits(): string[] {
        const holders = this.places.flatMap(({ run }) => run ?? []);
        const lockedOut = this.locked ? [...holders, ...this.lockedOut.values()] : [];
        const refused = [...lockedOut, ...this.dropped.values()].filter((run) => !this.isInControl(run));
        return [...new Set(refused.map(({ unitId }) => unitId))];
    }

    /** The call has no run. While apps wait for their turn, what it changed gets a place, so that it stays. */
    private admitAgent(press: Press | null): boolean {
        if (!press) {
            return !(this.locked || this.top);
        }
        this.lastDecision = press.moment;
        if (this.top) {
            this.putOnTop(null, { press });
        }
        this.settle();
        return true;
    }

    /** Whether a run may change the device although the user pressed nothing for that. If not, wyco may ask them. */
    private claim(run: Caller): boolean {
        this.watch(run);
        const isNew = !this.dropped.has(run.id) && !this.places.some((place) => place.run?.id === run.id);
        const left = this.places.find((place) => !place.run && place.unitId === run.unitId);
        if (isNew && left) {
            left.run = run;
        }
        if (this.locked) {
            if (!this.lockedOut.has(run.id)) {
                this.lockedOut.set(run.id, run);
                this.changed.next();
            }
            return false;
        }

        const { top } = this;
        const use = this.pressedUse(run);
        if (use?.press) {
            this.take(use.by, use.press, run);
            return true;
        }
        if (top && this.isPartOf(run, top)) {
            if (run.id !== top.run?.id) {
                top.helpers.set(run.id, run);
            }
            this.stopAsking(run);
            return true;
        }
        if (this.dropped.has(run.id)) {
            return false;
        }
        if (!top || this.mayInterrupt(run, top)) {
            this.putOnTop(run);
            this.settle();
            return true;
        }
        this.waitForTurn(run);
        return false;
    }

    /** By whom a run is used because the user pressed something, if nothing else came after that. */
    private pressedUse(run: Caller): Use | undefined {
        return usesOf(run).find(({ press }) => press !== null && this.counts(press));
    }

    /**
     * Whether a run has a place, or works for an app that has one. Also if it did so before: a program usually
     * ends soon after the app that used it.
     */
    private isInStack(run: Caller): boolean {
        const ids = [run.id, ...usesOf(run).map(({ by }) => by.id)];
        return this.places.some(({ run: holder, helpers }) => helpers.has(run.id) || ids.includes(holder?.id ?? ""));
    }

    private mayInterrupt(run: Caller, { unitId }: Place): boolean {
        const priority = unitId && { unit_id: run.unitId, over: unitId };
        return !this.isInStack(run) && Boolean(priority && this.choices.hasPriority(this.source, priority));
    }

    /** A run was refused. If it isn't in the stack yet, it gets a place now, or the user is asked. */
    private waitForTurn(run: Caller): void {
        if (this.isInStack(run) || this.questions.has(run.id)) {
            return;
        }
        if (this.declined.has(run.id)) {
            this.putAtBottom(run);
        } else {
            this.questions.set(run.id, { id: crypto.randomUUID(), unit_id: run.unitId, since: Date.now(), run });
        }
        this.changed.next();
    }

    /** The user pressed something in this view, perhaps to use a program. It gets the device at once. */
    private take(run: Caller, press: Press, program: Caller | null = null): void {
        this.lastDecision = press.moment;
        this.putOnTop(run, { press, program });
        this.settle();
    }

    /**
     * An app has only one place, and another one above that for a program that it uses. Agents have one for all
     * that they changed with single calls.
     */
    private putOnTop(run: Caller | null, { press = null, program = null, until = null }: Reason = {}): void {
        const isByAgent = !run || run.answersAgent;
        // A program that was switched on sets the device only for as long as it runs
        const isLasting = !run || ((run.runs === "screen" || isByAgent) && !this.isWantedBy(run));
        const isOwn = ({ run: holder, isByAgent: isAgents }: Place) =>
            !program && (holder ? holder.id === run?.id : isByAgent && isAgents);
        const own = this.places.splice(this.places.findLastIndex((place) => !isOwn(place)) + 1);
        for (const place of this.places.filter(isOwn)) {
            place.isDone = true;
        }

        const place = this.newPlace(run, {
            program,
            isByAgent,
            since: press?.moment ?? nextMoment(),
            isPressed: press !== null,
            stays: press !== null && !program && isLasting,
            before: own.length > 0 ? own[0]!.before : this.found(),
            until,
        });
        takeOver(place, own);
        this.places.push(place);
        if (run) {
            this.stopAsking(run);
            this.watch(run);
        }
    }

    private putAtBottom(run: Caller): void {
        this.places.unshift(this.newPlace(run, { before: this.places[0]?.before ?? null }));
    }

    private newPlace(run: Caller | null, over: Partial<Place>): Place {
        return {
            id: crypto.randomUUID(),
            unitId: run?.unitId ?? null,
            isByAgent: false,
            run,
            program: null,
            since: nextMoment(),
            isPressed: false,
            stays: false,
            before: null,
            until: null,
            helpers: new Map(),
            isDone: false,
            ...over,
        };
    }

    /** How the device is for the next one on top. A locked one stays as the user sets it. */
    private found(): Promise<unknown> | null {
        return this.locked ? null : this.save();
    }

    /** Takes away the places from this one on, and returns the device to how it was before them. */
    private cut(from: number): Place[] {
        const places = this.places.splice(from);
        const kept = from === 0 ? places.findLastIndex(({ stays }) => stays) : -1;
        this.restore(places[kept + 1]?.before ?? null);
        if (this.top) {
            takeOver(this.top, places);
        }
        return places;
    }

    /** The user doesn't want these any more, nor what works for them. */
    private drop(places: Place[]): void {
        for (const run of places.flatMap((place) => [place.run, ...helpersOf(place)])) {
            if (run && !run.ended.aborted) {
                this.dropped.set(run.id, run);
            }
        }
    }

    private stopAsking(run: Caller): void {
        if (this.questions.delete(run.id)) {
            this.changed.next();
        }
    }

    /** Whether a run has said so itself, and not only by making a change. */
    private isWantedBy({ id }: Caller): boolean {
        return this.listeners.some(({ run }) => run.id === id);
    }

    /** Hears once when a run ends. */
    private watch(run: Caller): void {
        if (this.watched.has(run.id) || run.ended.aborted) {
            return;
        }
        this.watched.add(run.id);
        run.ended.addEventListener("abort", () => this.end(run), { once: true });
    }

    private end(run: Caller): void {
        for (const place of this.places) {
            if (place.program?.id === run.id) {
                place.isDone = true;
            } else if (place.run?.id === run.id) {
                // It may only have been updated. One that the user declined asks again then
                place.isDone ||= this.declined.has(run.id);
                place.run = null;
            }
        }
        for (const runs of [this.watched, this.questions, this.declined, this.dropped, this.lockedOut]) {
            runs.delete(run.id);
        }
        this.settle();
    }

    /** A run is done with the device, and goes on without it. Later it may want it for something new. */
    private giveBack(run: Caller): void {
        this.stopAsking(run);
        this.dropped.delete(run.id);
        for (const place of this.places) {
            place.isDone ||= (place.program ?? place.run)?.id === run.id;
        }
        this.settle();
    }

    private save(): Promise<unknown> {
        return this.inOrder(() => this.reach("save", () => this.device.save()));
    }

    private restore(before: Promise<unknown> | null): void {
        if (!before) {
            return;
        }
        void this.inOrder(async () => {
            const saved = await before;
            if (saved !== undefined) {
                await this.reach("restore", () => this.device.restore(saved));
            }
        });
    }

    private inOrder(task: () => Promise<unknown>): Promise<unknown> {
        this.work = this.work.then(task);
        return this.work;
    }

    /** One that fails must not keep a run waiting for good, and only costs the user the old state. */
    private async reach(what: string, task: () => Promise<unknown>): Promise<unknown> {
        const slow = setTimeout(() => this.report("wyco is still waiting for an answer"), SLOW_MS);
        try {
            const result = await task();
            this.report(null);
            return result;
        } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            console.error(`wyco: could not ${what} the state of "${this.source}": ${reason}`);
            this.report(reason);
            return undefined;
        } finally {
            clearTimeout(slow);
        }
    }

    private report(problem: string | null): void {
        if (this.problem !== problem) {
            this.problem = problem;
            this.changed.next();
        }
    }

    /** Those that had the device go on, and what the user locked is what they go back to. */
    private endLock(): void {
        if (!this.locked) {
            return;
        }
        this.choices.setLock(this.source, null);
        this.lockedOut.clear();
        const before = this.places.length > 0 ? this.save() : null;
        for (const place of this.places) {
            place.before = before;
        }
    }

    /** Lets the next app go on if those above it are over, and forgets the places that are done. */
    private tidy(): void {
        const isRunning = (place: Place) => !this.isOver(place);
        // What an agent changed needs no place once no app is left that could change it
        const goesOn = this.places.some((place) => place.run !== null && isRunning(place));
        const end = goesOn ? this.places.findLastIndex(isRunning) + 1 : 0;
        if (end < this.places.length) {
            this.cut(end);
        }
        this.places = this.places.filter((place, i, all) => {
            const above = all[i + 1];
            if (!above || !this.isDone(place)) {
                return true;
            }
            above.before = place.before;
            takeOver(above, [place]);
            return false;
        });
    }

    /** After any change: looks again at everyone who wants the device, the one who has waited longest first. */
    private settle(): void {
        this.endWhatIsTimed();
        this.tidy();
        if (!this.top || this.locked) {
            this.questions.clear();
        }
        for (const listener of this.listeners) {
            if (!this.claim(listener.run)) {
                this.tell(listener, false);
            }
        }
        const { work } = this;
        void work.then(() => {
            // Otherwise there is more to wait for by now
            if (work === this.work) {
                this.listeners.forEach((listener) => this.tell(listener, this.isInControl(listener.run)));
            }
        });
        this.waitForTime();
        this.changed.next();
    }

    private tell(listener: Listener, isInControl: boolean): void {
        if (listener.isInControl !== isInControl) {
            listener.isInControl = isInControl;
            listener.subscriber.next(isInControl);
        }
    }

    /** What the user decided for a time, once that has passed. */
    private endWhatIsTimed(): void {
        const now = Date.now();
        if (this.locked?.until && this.locked.until <= now) {
            this.endLock();
        }
        for (const place of this.places) {
            if (place.until !== null && place.until <= now) {
                place.isDone = true;
                this.drop([place]);
            }
        }
    }

    private waitForTime(): void {
        clearTimeout(this.timer);
        const ends = [this.locked?.until, ...this.places.map(({ until }) => until)].flatMap((until) => until ?? []);
        if (ends.length === 0) {
            return;
        }
        const end = Math.min(...ends);
        const check = () => (end <= Date.now() ? this.settle() : this.waitForTime());
        this.timer = setTimeout(check, Math.min(Math.max(end - Date.now(), 0), LONGEST_WAIT_MS));
        this.timer.unref();
    }
}
