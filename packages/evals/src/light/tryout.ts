import { setTimeout as sleep } from "node:timers/promises";
import type { Browser } from "@wyco/daemon";
import type { OpenView } from "../episode/screen.js";
import type { User } from "../episode/user.js";
import type { EpisodeWyco } from "../episode/wyco.js";
import type { Home } from "./home.js";

/** One thing that the user expects of an app, and whether it was so. */
export interface Check {
    rule: string;
    passed: boolean;
}

type Condition = () => boolean | Promise<boolean>;

const POLL_MS = 100;
/** A program that nobody follows any more goes on for five seconds. */
const PATIENCE_MS = 12_000;
const KEEPS_MS = 3000;

/** The user tries what the agent made, and notes what they see. */
export class Tryout {
    readonly checks: Check[] = [];
    private readonly opened: OpenView[] = [];

    constructor(
        readonly home: Home,
        private readonly wyco: EpisodeWyco,
        private readonly user: User,
        private readonly browser: Browser,
    ) {}

    /** Notes whether this becomes so after a while. */
    readonly sees = async (rule: string, isSo: Condition): Promise<boolean> => {
        const end = Date.now() + PATIENCE_MS;
        let passed = await isSo();
        while (!passed && Date.now() < end) {
            await sleep(POLL_MS);
            passed = await isSo();
        }
        return this.note(rule, passed);
    };

    /** Notes whether this is so now, and stays so. */
    readonly keeps = async (rule: string, isSo: Condition): Promise<boolean> => {
        const end = Date.now() + KEEPS_MS;
        let passed = await isSo();
        while (passed && Date.now() < end) {
            await sleep(POLL_MS);
            passed = await isSo();
        }
        return this.note(rule, passed);
    };

    /** Opens the view that the agent made last. */
    readonly open = async (): Promise<OpenView> => {
        const view = await this.user.openView(this.browser, this.user.approvedViews().at(-1)!);
        this.opened.push(view);
        return view;
    };

    readonly hasProgram = () => this.programs().length > 0;

    /** Whether something that the agent made may use this. */
    readonly mayUse = (capabilityId: string) =>
        this.wyco.gate.listUnits().some(({ active }) => active && Object.hasOwn(active.manifest.uses, capabilityId));

    /** Allows all that the user had turned off. */
    readonly turnAllOn = () => {
        for (const { id, active } of this.wyco.gate.listUnits()) {
            if (active) {
                this.wyco.gate.setTurnedOff(id, []);
            }
        }
    };

    /** Uses the switches in the shell's list. */
    readonly switchOn = () => this.switchAll("start");
    readonly switchOff = () => this.switchAll("stop");

    async end(): Promise<void> {
        for (const view of this.opened) {
            await view.close();
        }
    }

    private note(rule: string, passed: boolean): boolean {
        this.checks.push({ rule, passed });
        return passed;
    }

    private programs(): string[] {
        const units = this.wyco.gate.listUnits();
        return units.filter(({ active }) => active?.manifest.runs === "background").map(({ id }) => id);
    }

    private async switchAll(how: "start" | "stop"): Promise<void> {
        for (const id of this.programs()) {
            await this.wyco.switchProgram(id, how);
        }
    }
}
