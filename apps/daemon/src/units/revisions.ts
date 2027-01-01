import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
    RequesterSchema,
    RevisionRefSchema,
    UnitManifestSchema,
    type Requester,
    type UnitManifest,
} from "@wyco/core";
import { z } from "zod";

const AccessGrantSchema = RevisionRefSchema.extend({
    capability_id: z.string().min(1),
    /** Set if the user turned it on again while that update was in use. */
    turned_on_at: z.number().int().nonnegative().optional(),
});

/** Which update gave a unit its access to one capability. */
export type AccessGrant = z.infer<typeof AccessGrantSchema>;

const DecisionSchema = z.object({
    outcome: z.enum(["activated", "declined"]),
    /** `policy` when an update needed no more access, so nobody was asked. */
    by: z.enum(["user", "policy"]),
    at: z.number().int().nonnegative(),
    /**
     * Where all of the update's access came from: itself, or an earlier update that the user allowed.
     * An entry is left out if that was not known. Missing on refusals, which give no access.
     */
    access_from: z.array(AccessGrantSchema).optional(),
    /** What the user turned off of an activated update, by ID. They can change it while that is active. */
    turned_off: z.array(z.string()).optional(),
    /** What they said they don't want of one that they declined, by ID. */
    unwanted: z.array(z.string()).optional(),
});

export type RevisionDecision = z.infer<typeof DecisionSchema>;

const InstallationSchema = z.object({
    id: z.string().startsWith("inst_"),
    unit_id: z.string().min(1),
    active_revision: z.string().startsWith("rev_").nullable(),
    /** The one update that may be activated next. Always made against the active revision. */
    waiting_revision: z.string().startsWith("rev_").nullable(),
    /** By revision ID. An update that another one replaced while it waited has none. */
    decisions: z.record(z.string(), DecisionSchema),
});

/** One unit on one computer. Its ID stays the same through every update. */
export type Installation = z.infer<typeof InstallationSchema>;

const RevisionMetaSchema = z.object({
    id: z.string().startsWith("rev_"),
    /** Counts up from 1 within an installation, for people to refer to. */
    number: z.number().int().positive(),
    installation_id: z.string().startsWith("inst_"),
    unit_id: z.string().min(1),
    /** The revision that was active when this one was written, or null if none could run then. */
    parent_id: z.string().startsWith("rev_").nullable(),
    created_at: z.number().int().nonnegative(),
    submitted_by: RequesterSchema.optional(),
    /** What it could use when this was saved. Without that record, a revision can't run. */
    environment: z.string().startsWith("env_"),
    /** What the render check found. Only for a unit on the screen. */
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

const CodeSchema = z.object({ source: z.string(), bundle: z.string() }).strict();

/** What the agent wrote, and what it was built into. */
export type Code = z.infer<typeof CodeSchema>;

export interface Revision extends RevisionMeta {
    manifest: UnitManifest;
    code: Code;
}

export interface RevisionProposal {
    /** The active revision the change was made against, or null for a first install. */
    parentId: string | null;
    manifest: UnitManifest;
    code: Code;
    /** What its code was built against. The gate accepts only what an update would be saved with now. */
    environment: string;
    viewCheck?: RevisionMeta["view_check"];
    submittedBy?: Requester;
}

export type RevisionErrorCode =
    | "NOT_FOUND"
    | "STALE_PARENT"
    | "STALE_SOURCE"
    | "NOT_WAITING"
    | "CORRUPT";

export class RevisionError extends Error {
    readonly code: RevisionErrorCode;

    constructor(code: RevisionErrorCode, message: string) {
        super(message);
        this.name = "RevisionError";
        this.code = code;
    }
}

const REVISION_ID = /^rev_[0-9a-f-]{36}$/;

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
    meta: Pick<RevisionMeta, "installation_id" | "parent_id" | "environment">,
    manifest: unknown,
    code: unknown,
): string {
    const content = [meta.installation_id, meta.parent_id, manifest, code, meta.environment];
    return crypto.createHash("sha256").update(canonicalJson(content)).digest("hex");
}

export function writeJson(file: string, value: unknown): void {
    fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", flush: true });
}

export function readJson(file: string): unknown {
    return JSON.parse(fs.readFileSync(file, "utf8"));
}

/**
 * Every version of every unit, under `<stateDir>/units/<unit_id>/`:
 *
 * - `installation.json` names the active revision, and the update waiting to replace it.
 *   Replacing this file is the only way to switch.
 * - `revisions/<revision_id>/` holds one version, and is never changed once written.
 *
 * Both appear through a rename, so an interrupted write leaves the previous revision active.
 */
export class RevisionStore {
    private readonly unitsDir: string;

    constructor(stateDir: string) {
        this.unitsDir = path.join(stateDir, "units");
    }

    installation(unitId: string): Installation | null {
        const file = path.join(this.unitDir(unitId), "installation.json");
        if (!fs.existsSync(file)) {
            return null;
        }

        const parsed = InstallationSchema.safeParse(this.readOrCorrupt(file));
        if (!parsed.success || parsed.data.unit_id !== unitId) {
            throw new RevisionError("CORRUPT", `The installation record of "${unitId}" is damaged`);
        }
        return parsed.data;
    }

    /**
     * Saves a complete, verified update and leaves it waiting, in place of any update that was
     * waiting before. It changes nothing that runs until it is activated. Save the environment
     * first: a revision must never name one that does not exist.
     */
    propose(unitId: string, proposal: RevisionProposal): Revision {
        const installation = this.installation(unitId) ?? this.newInstallation(unitId);
        const revision = this.write(installation, proposal);
        this.saveInstallation({ ...installation, waiting_revision: revision.id });
        return revision;
    }

    /**
     * Switches to the waiting revision. The store does not know who approved it, so only the gate
     * may call this. Refuses a revision that was declined or replaced since it was shown.
     */
    activate(
        unitId: string,
        revisionId: string,
        by: RevisionDecision["by"],
        accessFrom?: AccessGrant[],
        turnedOff: readonly string[] = [],
    ): Installation {
        const installation = this.installationWaitingOn(unitId, revisionId);

        // Reading it checks that nothing in it changed since it was verified
        const revision = this.get(unitId, revisionId);

        const next: Installation = {
            ...installation,
            active_revision: revision.id,
            waiting_revision: null,
            decisions: {
                ...installation.decisions,
                [revision.id]: {
                    outcome: "activated",
                    by,
                    at: Date.now(),
                    access_from: accessFrom,
                    ...(turnedOff.length > 0 ? { turned_off: [...turnedOff] } : {}),
                },
            },
        };
        this.saveInstallation(next);
        return next;
    }

    /** Changes what is off in the active revision. */
    setTurnedOff(unitId: string, turnedOff: readonly string[], accessFrom: AccessGrant[]): void {
        const installation = this.installation(unitId);
        const active = installation?.active_revision;
        const decision = active && installation.decisions[active];
        if (!decision) {
            throw new RevisionError("NOT_FOUND", `Unit "${unitId}" has no version in use`);
        }
        const { turned_off: _, ...rest } = decision;
        const next = { ...rest, access_from: accessFrom, ...(turnedOff.length > 0 ? { turned_off: [...turnedOff] } : {}) };
        this.saveInstallation({ ...installation, decisions: { ...installation.decisions, [active]: next } });
    }

    /** Drops the waiting update. It stays in the list, and the active revision is untouched. */
    decline(unitId: string, revisionId: string, unwanted: readonly string[] = []): Installation {
        const installation = this.installationWaitingOn(unitId, revisionId);

        const next: Installation = {
            ...installation,
            waiting_revision: null,
            decisions: {
                ...installation.decisions,
                [revisionId]: {
                    outcome: "declined",
                    by: "user",
                    at: Date.now(),
                    ...(unwanted.length > 0 ? { unwanted: [...unwanted] } : {}),
                },
            },
        };
        this.saveInstallation(next);
        return next;
    }

    /** What should be running. Reads and checks every file, so keep the result. */
    active(unitId: string): Revision | null {
        const revisionId = this.installation(unitId)?.active_revision;
        if (!revisionId) {
            return null;
        }
        return this.get(unitId, revisionId);
    }

    /** The update that `activate` or `decline` would act on. */
    waiting(unitId: string): Revision | null {
        const revisionId = this.installation(unitId)?.waiting_revision;
        if (!revisionId) {
            return null;
        }
        return this.get(unitId, revisionId);
    }

    get(unitId: string, revisionId: string): Revision {
        const installation = this.installation(unitId);
        const dir = path.join(this.revisionsDir(unitId), revisionId);
        // IDs can come from a caller, so one must never be able to name another path
        if (!installation || !REVISION_ID.test(revisionId) || !fs.existsSync(dir)) {
            throw new RevisionError("NOT_FOUND", `Revision "${revisionId}" of "${unitId}" not found`);
        }

        const meta = this.readMeta(dir);
        if (meta?.id !== revisionId || meta.installation_id !== installation.id) {
            throw new RevisionError("CORRUPT", `Revision "${revisionId}" is damaged`);
        }

        const manifest = this.readOrCorrupt(path.join(dir, "manifest.json"));
        const code = this.readOrCorrupt(path.join(dir, "code.json"));
        if (digestOf(meta, manifest, code) !== meta.digest) {
            throw new RevisionError("CORRUPT", `Revision "${revisionId}" changed after it was saved`);
        }
        return { ...meta, manifest: UnitManifestSchema.parse(manifest), code: CodeSchema.parse(code) };
    }

    /** Newest first. Contents are not read or checked, so use `get` before relying on one. */
    list(unitId: string): RevisionListing[] {
        const installation = this.installation(unitId);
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

    private write(installation: Installation, proposal: RevisionProposal): Revision {
        const { parentId, environment, viewCheck, submittedBy } = proposal;
        const { manifest, code } = structuredClone({ manifest: proposal.manifest, code: proposal.code });
        const identity = { installation_id: installation.id, parent_id: parentId, environment };
        const newest = this.listFor(installation)[0];
        const meta: RevisionMeta = {
            id: `rev_${crypto.randomUUID()}`,
            number: (newest?.number ?? 0) + 1,
            ...identity,
            unit_id: installation.unit_id,
            created_at: Date.now(),
            ...(submittedBy ? { submitted_by: submittedBy } : {}),
            ...(viewCheck ? { view_check: viewCheck } : {}),
            digest: digestOf(identity, manifest, code),
        };

        const parentDir = this.revisionsDir(installation.unit_id);
        const draftDir = path.join(parentDir, `.tmp-${meta.id}`);
        fs.mkdirSync(draftDir, { recursive: true });

        try {
            writeJson(path.join(draftDir, "revision.json"), meta);
            writeJson(path.join(draftDir, "manifest.json"), manifest);
            writeJson(path.join(draftDir, "code.json"), code);
            fs.renameSync(draftDir, path.join(parentDir, meta.id));
        } catch (err) {
            fs.rmSync(draftDir, { recursive: true, force: true });
            throw err;
        }

        return { ...meta, manifest, code };
    }

    private listFor(installation: Installation): RevisionMeta[] {
        const dir = this.revisionsDir(installation.unit_id);
        if (!fs.existsSync(dir)) {
            return [];
        }

        const revisions: RevisionMeta[] = [];
        for (const name of fs.readdirSync(dir)) {
            // Skips unfinished writes
            if (!REVISION_ID.test(name)) {
                continue;
            }

            // Skips what an earlier unit with this ID left behind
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

    private installationWaitingOn(unitId: string, revisionId: string): Installation {
        const installation = this.installation(unitId);
        if (!installation) {
            throw new RevisionError("NOT_FOUND", `Unit "${unitId}" has no versions`);
        }
        if (installation.waiting_revision !== revisionId) {
            throw new RevisionError("NOT_WAITING", `Revision "${revisionId}" of "${unitId}" is not waiting`);
        }
        return installation;
    }

    private newInstallation(unitId: string): Installation {
        return {
            id: `inst_${crypto.randomUUID()}`,
            unit_id: unitId,
            active_revision: null,
            waiting_revision: null,
            decisions: {},
        };
    }

    private saveInstallation(installation: Installation): void {
        const dir = this.unitDir(installation.unit_id);
        fs.mkdirSync(dir, { recursive: true });

        const draft = path.join(dir, "installation.json.tmp");
        writeJson(draft, installation);
        fs.renameSync(draft, path.join(dir, "installation.json"));
    }

    private unitDir(unitId: string): string {
        return path.join(this.unitsDir, unitId);
    }

    private revisionsDir(unitId: string): string {
        return path.join(this.unitDir(unitId), "revisions");
    }
}
