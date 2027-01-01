import fs from "node:fs";
import path from "node:path";
import { EnvironmentSchema, environmentId, type Environment } from "../gate/environments.js";
import { inTodaysFormat } from "./old-environments.js";
import { RevisionError, readJson, writeJson } from "./revisions.js";

const ENVIRONMENT_ID = /^env_[0-9a-f]{64}$/;

/**
 * Every Environment that an update was saved with, under `<stateDir>/environments/`. The name of a
 * file is the digest of what it holds, so a file never changes, and updates of any unit share it.
 */
export class EnvironmentStore {
    private readonly dir: string;

    constructor(stateDir: string) {
        this.dir = path.join(stateDir, "environments");
    }

    /**
     * What a revision was saved with, in the format of today. Throws if that cannot be read, and never makes
     * up another.
     */
    get(id: string): Environment {
        // IDs come from saved files, so one must never be able to name another path
        if (!ENVIRONMENT_ID.test(id)) {
            throw new RevisionError("CORRUPT", `"${id}" is not the ID of an environment`);
        }

        let stored: unknown;
        try {
            stored = readJson(this.fileOf(id));
        } catch {
            throw new RevisionError("CORRUPT", `Environment "${id}" cannot be read`);
        }

        const parsed = EnvironmentSchema.safeParse(inTodaysFormat(stored));
        if (environmentId(stored) !== id || !parsed.success) {
            throw new RevisionError("CORRUPT", `Environment "${id}" is damaged, or from a newer wyco`);
        }
        return parsed.data;
    }

    /** Returns only when it can be read back. */
    save(environment: Environment): void {
        const id = environmentId(environment);
        if (!this.isIntact(id)) {
            fs.mkdirSync(this.dir, { recursive: true });
            // The ID proves that this is what a damaged file held, so it is safe to replace
            const draft = `${this.fileOf(id)}.tmp`;
            writeJson(draft, environment);
            fs.renameSync(draft, this.fileOf(id));
            this.get(id);
        }
    }

    private isIntact(id: string): boolean {
        try {
            this.get(id);
            return true;
        } catch {
            return false;
        }
    }

    private fileOf(id: string): string {
        return path.join(this.dir, `${id}.json`);
    }
}
