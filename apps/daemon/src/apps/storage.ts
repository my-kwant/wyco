import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
    ApplicationLifecycleSchema,
    type ApplicationLifecycle,
    type ApplicationManifest,
} from "@wyco/core";
import { z } from "zod";
import { SavedManifestSchema } from "./saved-manifest.js";

const PersistedAppMetaSchema = z.object({
    id: z.string().min(1),
    lifecycle: ApplicationLifecycleSchema,
    plannedManifest: SavedManifestSchema,
    frozenManifest: SavedManifestSchema.nullable(),
    props: z.record(z.unknown()).default({}),
    updated_at: z.number().int().nonnegative(),
});

export interface PersistedAppRecord {
    id: string;
    lifecycle: ApplicationLifecycle;
    plannedManifest: ApplicationManifest;
    frozenManifest: ApplicationManifest | null;
    props: Record<string, unknown>;
    sources: { watcher?: string; view?: string };
    updated_at: number;
}

/** Starts the name of a folder that is being deleted. No app ID can start with a dot. */
const REMOVED = ".removed-";

const APP_ID = /^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,99}$/;

/**
 * Why a new app cannot have this ID, or null if it can. Each app has a folder named after its ID,
 * and two IDs that differ only in case share one on some computers.
 */
export function appIdProblem(appId: string, existing: Iterable<string>): string | null {
    if (!APP_ID.test(appId)) {
        return `The app ID "${appId}" can't be used. Use at most 100 letters, digits, ".", "_" and "-", starting with a letter, a digit or "_".`;
    }

    const folder = safeAppDirName(appId).toLowerCase();
    for (const other of existing) {
        if (safeAppDirName(other).toLowerCase() === folder) {
            return `The app ID "${appId}" is too close to "${other}", which another app has. Choose a different one.`;
        }
    }
    return null;
}

export function safeAppDirName(appId: string): string {
    const name = appId.replace(/[^a-zA-Z0-9._-]+/g, "_");
    // "." and ".." would name a folder outside this app's own
    return /^\.+$/.test(name) ? "_" : name;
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

/** The IDs of the environments that an app's updates name. Read as text, so that damage hides none. */
function environmentsNamedIn(appDir: string): string[] {
    const revisionsDir = path.join(appDir, "revisions");
    const names = ifThere(() => fs.readdirSync(revisionsDir)) ?? [];
    return names.flatMap((name) => {
        const record = ifThere(() => fs.readFileSync(path.join(revisionsDir, name, "revision.json"), "utf8"));
        return record?.match(/env_[0-9a-f]{64}/g) ?? [];
    });
}

/**
 * Durable on-disk store (`~/.wyco/apps/<app_id>/`) so installed applications,
 * frozen approvals, source code, and agent-authored `props` survive daemon restarts
 * and can be recalled across agent harnesses.
 */
export class DiskAppStore {
    readonly rootDir: string;
    readonly appsDir: string;

    constructor(stateDir: string) {
        this.rootDir = stateDir;
        this.appsDir = path.join(stateDir, "apps");
        fs.mkdirSync(this.appsDir, { recursive: true });
    }

    saveApp(record: PersistedAppRecord): void {
        const dir = path.join(this.appsDir, safeAppDirName(record.id));
        fs.mkdirSync(dir, { recursive: true });

        const meta = {
            id: record.id,
            lifecycle: record.lifecycle,
            plannedManifest: record.plannedManifest,
            frozenManifest: record.frozenManifest,
            props: record.props,
            updated_at: record.updated_at,
        };
        const tmpMeta = path.join(dir, "meta.json.tmp");
        fs.writeFileSync(tmpMeta, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
        fs.renameSync(tmpMeta, path.join(dir, "meta.json"));

        if (record.sources.watcher !== undefined) {
            fs.writeFileSync(path.join(dir, "watcher.ts"), record.sources.watcher, "utf8");
        }
        if (record.sources.view !== undefined) {
            fs.writeFileSync(path.join(dir, "view.tsx"), record.sources.view, "utf8");
        }
    }

    /**
     * Takes away an app's folder in one step. Deleting it file by file could be interrupted, and what is
     * left of an old approval must never count for a new app with the same ID.
     *
     * Returns where the folder is until `deleteRemoved`, or null if there was none.
     */
    removeApp(appId: string): string | null {
        const removed = path.join(this.appsDir, `${REMOVED}${crypto.randomUUID()}`);
        return ifThere(() => {
            fs.renameSync(path.join(this.appsDir, safeAppDirName(appId)), removed);
            return removed;
        });
    }

    /**
     * Deletes the folder of each removed app, and first the environments that no other app names. A
     * folder stays as long as anything that it names does. Deletes all that it can before it throws.
     */
    deleteRemoved(): void {
        const dirs = fs
            .readdirSync(this.appsDir, { withFileTypes: true })
            .filter((ent) => ent.isDirectory())
            .map(({ name }) => path.join(this.appsDir, name));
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

    loadAllApps(): PersistedAppRecord[] {
        if (!fs.existsSync(this.appsDir)) return [];
        const entries = fs.readdirSync(this.appsDir, { withFileTypes: true });
        const loaded: PersistedAppRecord[] = [];

        for (const ent of entries) {
            if (!ent.isDirectory() || ent.name.startsWith(REMOVED)) continue;
            const dir = path.join(this.appsDir, ent.name);
            const metaPath = path.join(dir, "meta.json");
            if (!fs.existsSync(metaPath)) continue;

            try {
                const rawMeta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
                const meta = PersistedAppMetaSchema.parse(rawMeta);
                const watcherPath = path.join(dir, "watcher.ts");
                const viewPath = path.join(dir, "view.tsx");
                const sources: { watcher?: string; view?: string } = {};
                if (fs.existsSync(watcherPath)) {
                    sources.watcher = fs.readFileSync(watcherPath, "utf8");
                }
                if (fs.existsSync(viewPath)) {
                    sources.view = fs.readFileSync(viewPath, "utf8");
                }
                loaded.push({
                    ...meta,
                    // Running watchers don't persist across daemon restarts; restore to approved/stopped
                    lifecycle: meta.lifecycle === "running" ? "approved" : meta.lifecycle,
                    sources,
                });
            } catch {
                // Skip corrupted entries rather than crashing daemon startup
            }
        }

        return loaded.sort((a, b) => b.updated_at - a.updated_at);
    }
}
