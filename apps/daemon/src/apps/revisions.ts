import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { RequesterSchema, type ApplicationManifest, type Requester } from "@wyco/core";
import { z } from "zod";
import { SavedManifestSchema } from "./saved-manifest.js";
import { safeAppDirName, type PersistedAppRecord } from "./storage.js";

const DecisionSchema = z.object({
    outcome: z.enum(["activated", "declined"]),
    /** `policy` when an update needed no more access, so nobody was asked. */
    by: z.enum(["user", "policy"]),
    at: z.number().int().nonnegative(),
});

export type RevisionDecision = z.infer<typeof DecisionSchema>;

const InstallationSchema = z.object({
    id: z.string().startsWith("inst_"),
    app_id: z.string().min(1),
    active_revision: z.string().startsWith("rev_").nullable(),
    /** The one update that may be activated next. Always made against the active revision. */
    waiting_revision: z.string().startsWith("rev_").nullable(),
    /** By revision ID. An update that another one replaced while it waited has none. */
    decisions: z.record(z.string(), DecisionSchema),
});

/** One user's installed application. Its ID stays the same through every update. */
export type Installation = z.infer<typeof InstallationSchema>;

const RevisionMetaSchema = z.object({
    id: z.string().startsWith("rev_"),
    /** Counts up from 1 within an installation, for people to refer to. */
    number: z.number().int().positive(),
    installation_id: z.string().startsWith("inst_"),
    app_id: z.string().min(1),
    /** The revision that was active when this one was written. */
    parent_id: z.string().startsWith("rev_").nullable(),
    /** Imported revisions come from apps saved before revisions existed. */
    origin: z.enum(["submitted", "imported"]),
    created_at: z.number().int().nonnegative(),
    /** Missing on imported revisions, and on those saved before this was kept. */
    submitted_by: RequesterSchema.optional(),
    components: z.array(z.string()),
    /**
     * What each component could use when this was saved, by component name. Missing on imported
     * revisions, and on those saved before this was kept.
     */
    environments: z.record(z.string(), z.string().startsWith("env_")).optional(),
    /** What the render check found. Missing on imported revisions and those without a view. */
    view_check: z.enum(["ok", "problems", "not_checked"]).optional(),
    digest: z.string().length(64),
});

export type RevisionMeta = z.infer<typeof RevisionMetaSchema>;

/**
 * `previous` ran before the active one. `replaced` never ran, because a newer update took its
 * place before the user decided.
 */
export type RevisionStatus = "active" | "waiting" | "declined" | "previous" | "replaced";

export interface RevisionListing extends RevisionMeta {
    status: RevisionStatus;
    decision: RevisionDecision | null;
}

export interface RevisionComponent {
    source: string;
    /** The built code. Missing only on imported revisions, which were saved without it. */
    bundle?: string;
}

export interface Revision extends RevisionMeta {
    manifest: ApplicationManifest;
    /** Keyed by component name, not by runtime, so an app can later hold several of each. */
    files: Record<string, RevisionComponent>;
}

export interface RevisionProposal {
    /** The active revision the change was made against, or null for a first install. */
    parentId: string | null;
    manifest: ApplicationManifest;
    files: Record<string, Required<RevisionComponent>>;
    viewCheck?: RevisionMeta["view_check"];
    submittedBy?: Requester;
}

export type RevisionErrorCode = "NOT_FOUND" | "STALE_PARENT" | "NOT_WAITING" | "INCOMPLETE" | "CORRUPT";

export class RevisionError extends Error {
    readonly code: RevisionErrorCode;

    constructor(code: RevisionErrorCode, message: string) {
        super(message);
        this.name = "RevisionError";
        this.code = code;
    }
}

const REVISION_ID = /^rev_[0-9a-f-]{36}$/;
const COMPONENT_NAME = /^[a-zA-Z][a-zA-Z0-9_-]*$/;

/** JSON with sorted keys, so the same content always gives the same digest. */
export function canonicalJson(value: unknown): string {
    return JSON.stringify(value, (_key, item: unknown) => {
        if (typeof item !== "object" || item === null || Array.isArray(item)) {
            return item;
        }

        const entries = Object.entries(item);
        entries.sort(([a], [b]) => (a < b ? -1 : 1));
        return Object.fromEntries(entries);
    });
}

function digestOf(
    meta: Pick<RevisionMeta, "installation_id" | "parent_id" | "environments">,
    manifest: unknown,
    files: Record<string, RevisionComponent>,
): string {
    const content: unknown[] = [meta.installation_id, meta.parent_id, manifest, files];
    // Left out when there are none, so that older digests still match
    if (meta.environments) {
        content.push(meta.environments);
    }
    return crypto.createHash("sha256").update(canonicalJson(content)).digest("hex");
}

export function writeJson(file: string, value: unknown): void {
    fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", flush: true });
}

export function readJson(file: string): unknown {
    return JSON.parse(fs.readFileSync(file, "utf8"));
}

/**
 * Every version of every installed application, under `<stateDir>/apps/<app_id>/`:
 *
 * - `installation.json` names the active revision, and the update waiting to replace it.
 *   Replacing this file is the only way to switch.
 * - `revisions/<revision_id>/` holds one version, and is never changed once written.
 *
 * Both appear through a rename, so an interrupted write leaves the previous revision active.
 */
export class RevisionStore {
    private readonly appsDir: string;

    constructor(stateDir: string) {
        this.appsDir = path.join(stateDir, "apps");
    }

    installation(appId: string): Installation | null {
        const file = path.join(this.appDir(appId), "installation.json");
        if (!fs.existsSync(file)) {
            return null;
        }

        const parsed = InstallationSchema.safeParse(this.readOrCorrupt(file));
        if (!parsed.success || parsed.data.app_id !== appId) {
            throw new RevisionError("CORRUPT", `The installation record of "${appId}" is damaged`);
        }
        return parsed.data;
    }

    /**
     * Saves a complete, verified update and leaves it waiting, in place of any update that was
     * waiting before. It changes nothing that runs until it is activated. Save the environments
     * first: a revision must never name one that does not exist.
     */
    propose(
        appId: string,
        proposal: RevisionProposal,
        environments?: RevisionMeta["environments"],
    ): Revision {
        const manifest = SavedManifestSchema.parse(proposal.manifest);
        if (manifest.id !== appId) {
            throw new RevisionError("INCOMPLETE", `The manifest belongs to "${manifest.id}"`);
        }

        const files: Record<string, RevisionComponent> = {};
        for (const name of Object.keys(manifest.components)) {
            const component = proposal.files[name];
            if (component?.source === undefined || component.bundle === undefined) {
                throw new RevisionError("INCOMPLETE", `Component "${name}" has no source or built code`);
            }
            files[name] = { source: component.source, bundle: component.bundle };
        }

        const installation = this.installation(appId) ?? this.newInstallation(appId);
        if (proposal.parentId !== installation.active_revision) {
            throw new RevisionError("STALE_PARENT", `"${appId}" was updated since this change was made`);
        }

        const revision = this.write(installation, {
            parentId: proposal.parentId,
            origin: "submitted",
            manifest,
            files,
            environments,
            viewCheck: proposal.viewCheck,
            submittedBy: proposal.submittedBy,
        });
        this.saveInstallation({ ...installation, waiting_revision: revision.id });
        return revision;
    }

    /**
     * Switches to the waiting revision. The store does not know who approved it, so only the gate
     * may call this. Refuses a revision that was declined or replaced since it was shown.
     */
    activate(appId: string, revisionId: string, by: RevisionDecision["by"]): Installation {
        const installation = this.installationWaitingOn(appId, revisionId);

        // Reading it checks that nothing in it changed since it was verified
        const revision = this.get(appId, revisionId);

        const next: Installation = {
            ...installation,
            active_revision: revision.id,
            waiting_revision: null,
            decisions: {
                ...installation.decisions,
                [revision.id]: { outcome: "activated", by, at: Date.now() },
            },
        };
        this.saveInstallation(next);
        return next;
    }

    /** Drops the waiting update. It stays in the list, and the active revision is untouched. */
    decline(appId: string, revisionId: string): Installation {
        const installation = this.installationWaitingOn(appId, revisionId);

        const next: Installation = {
            ...installation,
            waiting_revision: null,
            decisions: {
                ...installation.decisions,
                [revisionId]: { outcome: "declined", by: "user", at: Date.now() },
            },
        };
        this.saveInstallation(next);
        return next;
    }

    /** What should be running. Reads and checks every file, so keep the result. */
    active(appId: string): Revision | null {
        const revisionId = this.installation(appId)?.active_revision;
        if (!revisionId) {
            return null;
        }
        return this.get(appId, revisionId);
    }

    /** The update that `activate` or `decline` would act on. */
    waiting(appId: string): Revision | null {
        const revisionId = this.installation(appId)?.waiting_revision;
        if (!revisionId) {
            return null;
        }
        return this.get(appId, revisionId);
    }

    get(appId: string, revisionId: string): Revision {
        const installation = this.installation(appId);
        const dir = path.join(this.revisionsDir(appId), revisionId);
        // IDs can come from a caller, so one must never be able to name another path
        if (!installation || !REVISION_ID.test(revisionId) || !fs.existsSync(dir)) {
            throw new RevisionError("NOT_FOUND", `Revision "${revisionId}" of "${appId}" not found`);
        }

        const meta = this.readMeta(dir);
        if (meta?.id !== revisionId || meta.installation_id !== installation.id) {
            throw new RevisionError("CORRUPT", `Revision "${revisionId}" is damaged`);
        }

        // The digest covers the manifest as stored: reading it can change its form
        const storedManifest = this.readOrCorrupt(path.join(dir, "manifest.json"));
        const files = this.readFiles(dir, meta);
        if (digestOf(meta, storedManifest, files) !== meta.digest) {
            throw new RevisionError("CORRUPT", `Revision "${revisionId}" changed after it was saved`);
        }

        return { ...meta, manifest: SavedManifestSchema.parse(storedManifest), files };
    }

    /** Newest first. Contents are not read or checked, so use `get` before relying on one. */
    list(appId: string): RevisionListing[] {
        const installation = this.installation(appId);
        if (!installation) {
            return [];
        }

        return this.listFor(installation).map((meta) => ({
            ...meta,
            status: this.statusOf(installation, meta.id),
            decision: installation.decisions[meta.id] ?? null,
        }));
    }

    private statusOf(installation: Installation, revisionId: string): RevisionStatus {
        if (revisionId === installation.active_revision) {
            return "active";
        }
        if (revisionId === installation.waiting_revision) {
            return "waiting";
        }

        switch (installation.decisions[revisionId]?.outcome) {
            case "activated":
                return "previous";
            case "declined":
                return "declined";
            default:
                return "replaced";
        }
    }

    /**
     * Turns an app saved before revisions existed into an installation, without asking again: the
     * user approved its manifest. A manifest that was never approved becomes the waiting revision.
     * Does nothing for an app that already has revisions.
     */
    importApp(record: PersistedAppRecord): Installation {
        const existing = this.installation(record.id);
        if (existing) {
            return existing;
        }

        const installation = this.newInstallation(record.id);
        const { frozenManifest, plannedManifest, sources } = record;

        if (frozenManifest) {
            const approved = this.importRevision(installation, frozenManifest, sources);
            installation.active_revision = approved.id;
            installation.decisions[approved.id] = { outcome: "activated", by: "user", at: record.updated_at };
        }

        const hasNewerPlan = canonicalJson(plannedManifest) !== canonicalJson(frozenManifest);
        if (hasNewerPlan) {
            const waiting = this.importRevision(installation, plannedManifest, sources);
            installation.waiting_revision = waiting.id;
        }

        // Written last: if this is interrupted, the next start imports the app again from scratch
        this.saveInstallation(installation);
        return installation;
    }

    private importRevision(
        installation: Installation,
        manifest: ApplicationManifest,
        sources: PersistedAppRecord["sources"],
    ): Revision {
        const files: Record<string, RevisionComponent> = {};
        for (const [name, source] of Object.entries(sources)) {
            if (source !== undefined && name in manifest.components) {
                files[name] = { source };
            }
        }

        return this.write(installation, {
            parentId: installation.active_revision,
            origin: "imported",
            manifest,
            files,
        });
    }

    private write(
        installation: Installation,
        content: {
            parentId: string | null;
            origin: RevisionMeta["origin"];
            manifest: ApplicationManifest;
            files: Record<string, RevisionComponent>;
            environments?: RevisionMeta["environments"];
            viewCheck?: RevisionMeta["view_check"];
            submittedBy?: Requester;
        },
    ): Revision {
        const { manifest, files, environments } = content;
        const names = Object.keys(files);
        for (const name of names) {
            if (!COMPONENT_NAME.test(name)) {
                throw new RevisionError("INCOMPLETE", `"${name}" cannot be used as a component name`);
            }
        }

        const identity = {
            installation_id: installation.id,
            parent_id: content.parentId,
            ...(environments ? { environments } : {}),
        };
        const newest = this.listFor(installation)[0];
        const meta: RevisionMeta = {
            id: `rev_${crypto.randomUUID()}`,
            number: (newest?.number ?? 0) + 1,
            ...identity,
            app_id: installation.app_id,
            origin: content.origin,
            created_at: Date.now(),
            ...(content.submittedBy ? { submitted_by: content.submittedBy } : {}),
            components: names,
            ...(content.viewCheck ? { view_check: content.viewCheck } : {}),
            digest: digestOf(identity, manifest, files),
        };

        const parentDir = this.revisionsDir(installation.app_id);
        const draftDir = path.join(parentDir, `.tmp-${meta.id}`);
        fs.mkdirSync(draftDir, { recursive: true });

        try {
            writeJson(path.join(draftDir, "revision.json"), meta);
            writeJson(path.join(draftDir, "manifest.json"), manifest);
            for (const name of names) {
                writeJson(path.join(draftDir, `${name}.component.json`), files[name]);
            }
            fs.renameSync(draftDir, path.join(parentDir, meta.id));
        } catch (err) {
            fs.rmSync(draftDir, { recursive: true, force: true });
            throw err;
        }

        return { ...meta, manifest, files };
    }

    private readFiles(dir: string, meta: RevisionMeta): Record<string, RevisionComponent> {
        const ComponentSchema = z.object({ source: z.string(), bundle: z.string().optional() }).strict();

        const files: Record<string, RevisionComponent> = {};
        for (const name of meta.components) {
            const stored = COMPONENT_NAME.test(name)
                && this.readOrCorrupt(path.join(dir, `${name}.component.json`));
            const parsed = ComponentSchema.safeParse(stored);
            if (!parsed.success) {
                throw new RevisionError("CORRUPT", `Component "${name}" of "${meta.id}" is damaged`);
            }
            files[name] = parsed.data;
        }
        return files;
    }

    private listFor(installation: Installation): RevisionMeta[] {
        const dir = this.revisionsDir(installation.app_id);
        if (!fs.existsSync(dir)) {
            return [];
        }

        const revisions: RevisionMeta[] = [];
        for (const name of fs.readdirSync(dir)) {
            // Skips unfinished writes
            if (!REVISION_ID.test(name)) {
                continue;
            }

            // Skips what an interrupted import left behind, which has another installation ID
            const meta = this.readMeta(path.join(dir, name));
            if (meta?.installation_id === installation.id) {
                revisions.push(meta);
            }
        }
        return revisions.sort((a, b) => b.number - a.number);
    }

    private readMeta(dir: string): RevisionMeta | null {
        try {
            return RevisionMetaSchema.parse(readJson(path.join(dir, "revision.json")));
        } catch {
            return null;
        }
    }

    private readOrCorrupt(file: string): unknown {
        try {
            return readJson(file);
        } catch {
            throw new RevisionError("CORRUPT", `${path.basename(file)} cannot be read`);
        }
    }

    private installationWaitingOn(appId: string, revisionId: string): Installation {
        const installation = this.installation(appId);
        if (!installation) {
            throw new RevisionError("NOT_FOUND", `Application "${appId}" is not installed`);
        }
        if (installation.waiting_revision !== revisionId) {
            throw new RevisionError("NOT_WAITING", `Revision "${revisionId}" of "${appId}" is not waiting`);
        }
        return installation;
    }

    private newInstallation(appId: string): Installation {
        return {
            id: `inst_${crypto.randomUUID()}`,
            app_id: appId,
            active_revision: null,
            waiting_revision: null,
            decisions: {},
        };
    }

    private saveInstallation(installation: Installation): void {
        const dir = this.appDir(installation.app_id);
        fs.mkdirSync(dir, { recursive: true });

        const draft = path.join(dir, "installation.json.tmp");
        writeJson(draft, installation);
        fs.renameSync(draft, path.join(dir, "installation.json"));
    }

    private appDir(appId: string): string {
        return path.join(this.appsDir, safeAppDirName(appId));
    }

    private revisionsDir(appId: string): string {
        return path.join(this.appDir(appId), "revisions");
    }
}
