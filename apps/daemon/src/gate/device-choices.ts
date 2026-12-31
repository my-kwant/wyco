import fs from "node:fs";
import { Subject } from "rxjs";
import { z } from "zod";

const LockSchema = z.object({
    /** Null for until the user unlocks it. */
    until: z.number().int().nullable(),
});
/** No app may change a device, whatever else the user decided. */
export type Lock = z.infer<typeof LockSchema>;

export const PrioritySchema = z.object({ unit_id: z.string().min(1), over: z.string().min(1) });
/** One unit may always interrupt another, without a question. */
export type Priority = z.infer<typeof PrioritySchema>;

const ChoicesSchema = z.object({
    locked: LockSchema.nullable().default(null),
    priorities: z.array(PrioritySchema).default([]),
});
type Choices = z.infer<typeof ChoicesSchema>;

const ChoicesFileSchema = z.record(ChoicesSchema);

const NONE: Choices = { locked: null, priorities: [] };

function isSame(a: Priority, b: Priority): boolean {
    return a.unit_id === b.unit_id && a.over === b.over;
}

/** What the user decided about each device, by source. With a file, that still holds after a restart. */
export class DeviceChoices {
    /** Emits after each change. */
    readonly changes$ = new Subject<void>();
    private choices: Record<string, Choices> = {};

    constructor(private readonly file?: string) {
        if (!file || !fs.existsSync(file)) {
            return;
        }
        try {
            this.choices = ChoicesFileSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
        } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            console.error(`wyco: ${file} can't be read, so what you decided about devices is lost: ${reason}`);
        }
    }

    of(source: string): Readonly<Choices> {
        return this.choices[source] ?? NONE;
    }

    setLock(source: string, locked: Lock | null): void {
        this.save({ ...this.choices, [source]: { ...this.of(source), locked } });
    }

    hasPriority(source: string, priority: Priority): boolean {
        return this.of(source).priorities.some((other) => isSame(other, priority));
    }

    addPriority(source: string, priority: Priority): void {
        this.dropPriorities((other, of) => of === source && isSame(other, priority));
        const { locked, priorities } = this.of(source);
        this.save({ ...this.choices, [source]: { locked, priorities: [...priorities, priority] } });
    }

    dropPriority(source: string, priority: Priority): void {
        this.dropPriorities((other, of) => of === source && isSame(other, priority));
    }

    /** Drops what was decided about a removed unit. Another one may get the ID later. */
    forget(unitId: string): void {
        this.dropPriorities(({ unit_id: id, over }) => id === unitId || over === unitId);
    }

    private dropPriorities(isDropped: (priority: Priority, source: string) => boolean): void {
        const left = Object.entries(this.choices).map(([source, { locked, priorities }]) => [
            source,
            { locked, priorities: priorities.filter((priority) => !isDropped(priority, source)) },
        ]);
        this.save(Object.fromEntries(left));
    }

    private save(choices: Record<string, Choices>): void {
        const isSet = ({ locked, priorities }: Choices) => locked !== null || priorities.length > 0;
        const next = Object.fromEntries(Object.entries(choices).filter(([, of]) => isSet(of)));
        if (JSON.stringify(next) === JSON.stringify(this.choices)) {
            return;
        }
        this.choices = next;
        if (this.file) {
            const draft = `${this.file}.tmp`;
            fs.writeFileSync(draft, `${JSON.stringify(next, null, 2)}\n`, "utf8");
            fs.renameSync(draft, this.file);
        }
        this.changes$.next();
    }
}
