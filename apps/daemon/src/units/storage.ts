import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
    AskReasonSchema,
    UNIT_ID,
    UnitLifecycleSchema,
    UnitManifestSchema,
    capabilityExportName,
} from "@wyco/core";
import { z } from "zod";

/** One of the reasons had another name until 2027. */
const SavedReasonSchema = z.preprocess((reason) => (reason === "destructive" ? "always" : reason), AskReasonSchema);

/** Until 2027, a unit kept what the agent sent last, also once that was submitted. */
function withDraft(saved: unknown): unknown {
    const old = z.object({ plannedManifest: z.unknown(), source: z.string().optional() }).passthrough().safeParse(saved);
    if (!old.success || old.data.plannedManifest === undefined) {
        return saved;
    }
    const { plannedManifest: manifest, source, ...rest } = old.data;
    return { ...rest, draft: source === undefined ? { manifest } : { manifest, source } };
}

const SavedUnitSchema = z
    .object({
        id: z.string().regex(UNIT_ID),
        lifecycle: UnitLifecycleSchema,
        /** What an agent works on. Missing if nothing has changed since it was last submitted. */
        draft: z
            .object({
                manifest: UnitManifestSchema,
                source: z.string().optional(),
                input: z.record(z.unknown()).optional(),
                sample_data: z.record(z.unknown()).optional(),
            })
            .strict()
            .optional(),
        /** What an agent or the user gave the unit. */
        input: z.record(z.unknown()),
        /** What the user no longer wants to be asked about. Missing if that is nothing. */
        unasked: z.array(SavedReasonSchema).optional(),
        updatedAt: z.number().int().nonnegative(),
    })
    .strict();

/** What is kept of a unit beside its revisions. */
export type SavedUnit = z.infer<typeof SavedUnitSchema>;

/** Starts the name of a folder that is being deleted. No unit ID can start with a dot. */
const REMOVED = ".removed-";

/**
 * Why a new unit cannot have this ID, or null if it can. Code calls a unit by a name made from its ID,
 * and has to tell two units apart. That also keeps their folders apart where case doesn't count.
 */
export function unitIdProblem(unitId: string, existing: Iterable<string>): string | null {
    if (!UNIT_ID.test(unitId)) {
        return `The unit ID "${unitId}" can't be used. Use at most 64 letters, digits, "_" and "-", starting with a letter.`;
    }

    const name = capabilityExportName(unitId).toLowerCase();
    for (const other of existing) {
        if (other !== unitId && capabilityExportName(other).toLowerCase() === name) {
            return `The unit ID "${unitId}" is too close to "${other}", which another unit has. Choose a different one.`;
        }
    }
    return null;
}

/** Null if there is no such file. Throws if there may be one that can't be read. */
function ifThere<T>(read: () => T): T | null {
    try {
        return read();
    } catch (err) {
        if (["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) {
            return null;
        }
        throw err;
    }
}

/** The IDs of the environments that a unit's updates name. Read as text, so that damage hides none. */
function environmentsNamedIn(unitDir: string): string[] {
    const revisionsDir = path.join(unitDir, "revisions");
    const names = ifThere(() => fs.readdirSync(revisionsDir)) ?? [];
    return names.flatMap((name) => {
        const record = ifThere(() => fs.readFileSync(path.join(revisionsDir, name, "revision.json"), "utf8"));
        return record?.match(/env_[0-9a-f]{64}/g) ?? [];
    });
}

/** Keeps units in `<stateDir>/units/<unit_id>/`, so that they are still there after a restart. */
export class DiskUnitStore {
    readonly rootDir: string;
    readonly unitsDir: string;

    constructor(stateDir: string) {
        this.rootDir = stateDir;
        this.unitsDir = path.join(stateDir, "units");
        fs.mkdirSync(this.unitsDir, { recursive: true });
    }

    saveUnit(unit: SavedUnit): void {
        const dir = path.join(this.unitsDir, unit.id);
        fs.mkdirSync(dir, { recursive: true });
        const draft = path.join(dir, "unit.json.tmp");
        fs.writeFileSync(draft, `${JSON.stringify(unit, null, 2)}\n`, "utf8");
        fs.renameSync(draft, path.join(dir, "unit.json"));
    }

    /**
     * Takes away a unit's folder in one step. Deleting it file by file could be interrupted, and what is
     * left of an old approval must never count for a new unit with the same ID.
     *
     * Returns where the folder is until `deleteRemoved`, or null if there was none.
     */
    removeUnit(unitId: string): string | null {
        const removed = path.join(this.unitsDir, `${REMOVED}${crypto.randomUUID()}`);
        return ifThere(() => {
            fs.renameSync(path.join(this.unitsDir, unitId), removed);
            return removed;
        });
    }

    /**
     * Deletes the folder of each removed unit, and first the environments that no other unit names. A
     * folder stays as long as anything that it names does. Deletes all that it can before it throws.
     */
    deleteRemoved(): void {
        const dirs = fs
            .readdirSync(this.unitsDir, { withFileTypes: true })
            .filter((ent) => ent.isDirectory())
            .map(({ name }) => path.join(this.unitsDir, name));
        const isRemoved = (dir: string) => path.basename(dir).startsWith(REMOVED);
        const removed = dirs.filter(isRemoved);
        if (removed.length === 0) {
            return;
        }

        const inUse = new Set(dirs.filter((dir) => !isRemoved(dir)).flatMap(environmentsNamedIn));
        const problems: unknown[] = [];
        for (const dir of removed) {
            try {
                for (const id of environmentsNamedIn(dir).filter((id) => !inUse.has(id))) {
                    fs.rmSync(path.join(this.rootDir, "environments", `${id}.json`), { force: true });
                }
                fs.rmSync(dir, { recursive: true, force: true });
            } catch (err) {
                problems.push(err);
            }
        }
        if (problems.length > 0) {
            throw problems[0];
        }
    }

    /** The latest first. */
    loadAll(): SavedUnit[] {
        const names = fs.readdirSync(this.unitsDir).filter((name) => UNIT_ID.test(name));
        const units = names.flatMap((name): SavedUnit[] => {
            try {
                const saved = fs.readFileSync(path.join(this.unitsDir, name, "unit.json"), "utf8");
                const unit = SavedUnitSchema.parse(withDraft(JSON.parse(saved)));
                // Nothing goes on running when wyco ends
                return [{ ...unit, lifecycle: unit.lifecycle === "running" ? "approved" : unit.lifecycle }];
            } catch {
                // One damaged file must not keep the others from starting
                return [];
            }
        });
        return units.sort((a, b) => b.updatedAt - a.updatedAt);
    }
}
