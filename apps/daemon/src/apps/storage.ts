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

    loadAllApps(): PersistedAppRecord[] {
        if (!fs.existsSync(this.appsDir)) return [];
        const entries = fs.readdirSync(this.appsDir, { withFileTypes: true });
        const loaded: PersistedAppRecord[] = [];

        for (const ent of entries) {
            if (!ent.isDirectory()) continue;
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
