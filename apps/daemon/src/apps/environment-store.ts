import fs from "node:fs";
import path from "node:path";
import type { ComponentName } from "@wyco/core";
import {
    EnvironmentSchema,
    environmentId,
    type Environment,
    type Environments,
} from "../gate/environments.js";
import { RevisionError, readJson, writeJson, type EnvironmentIds, type Revision } from "./revisions.js";

const ENVIRONMENT_ID = /^env_[0-9a-f]{64}$/;

/**
 * Every Environment that an update was saved with, under `<stateDir>/environments/`. The name of a
 * file is the digest of what it holds, so a file never changes, and updates of any app share it.
 */
export class EnvironmentStore {
    private readonly dir: string;

    constructor(stateDir: string) {
        this.dir = path.join(stateDir, "environments");
    }

    /** Returns only when each one can be read back. */
    saveAll(environments: Environments): EnvironmentIds {
        return Object.fromEntries(
            Object.entries(environments).map(([name, environment]) => [name, this.save(environment)]),
        );
    }

    /**
     * What each component of a revision may use. Throws if that cannot be read for all of them, and
     * never makes up another.
     */
    of({ id: revisionId, manifest, environments = {} }: Revision): Environments {
        const access: Environments = {};
        for (const name of Object.keys(manifest.components) as ComponentName[]) {
            const id = environments[name];
            if (id === undefined) {
                throw new RevisionError("CORRUPT", `"${revisionId}" has no record of what its ${name} may use`);
            }
            access[name] = this.get(id);
        }
        return access;
    }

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

        const parsed = EnvironmentSchema.safeParse(stored);
        if (environmentId(stored) !== id || !parsed.success) {
            throw new RevisionError("CORRUPT", `Environment "${id}" is damaged, or from a newer wyco`);
        }
        return parsed.data;
    }

    private save(environment: Environment): string {
        const id = environmentId(environment);
        if (!this.isIntact(id)) {
            fs.mkdirSync(this.dir, { recursive: true });
            // The ID proves that this is what a damaged file held, so it is safe to replace
            const draft = `${this.fileOf(id)}.tmp`;
            writeJson(draft, environment);
            fs.renameSync(draft, this.fileOf(id));
            this.get(id);
        }
        return id;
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
