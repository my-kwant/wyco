/**
 * How an agent writes the manifests of units, and how they are read back into a neutral description
 * that can be graded. Another form can be measured beside it: each is written from, and read into, the
 * same description. docs/remodel.md has the results of the three forms from before units.
 */
import fs from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { ConfirmationModeSchema, JsonSchemaSchema, type ConfirmationMode, type JsonSchema } from "@wyco/core";
import { z } from "zod";
import { OFFERS } from "./tasks.js";

export type StateAccess = "read" | "read_write";

export interface PartGrant {
    tier: string;
    confirm?: ConfirmationMode;
}

/** One view or program, and everything it may use. */
export interface Part {
    name: string;
    kind: "view" | "watcher";
    /** What it was made for, if the user asked for several things at once. */
    app?: string;
    capabilities: Record<string, PartGrant>;
    /** Keyed by the file. */
    state: Record<string, StateAccess>;
    input?: JsonSchema;
    output?: UnitOutput;
    /** The units its code uses. */
    units?: string[];
    /** Capabilities and documents it reaches through those. */
    through?: string[];
    /** Capabilities the user cannot decline. */
    required?: string[];
}

export interface UnitOutput {
    shape: "request" | "stream";
    schema: JsonSchema;
}

export interface AppDescription {
    id: string;
    name: string;
    purpose: string;
    state: Record<string, JsonSchema>;
    parts: Part[];
    /** Views that no other view shows. */
    screens?: string[];
}

/** What the user already has. */
export type SavedApps = Record<string, { revision: number; app: AppDescription }>;

export type ReadResult = { app: AppDescription; problems: [] } | { app?: undefined; problems: string[] };

export interface ManifestForm {
    /** What is written and how to reply. */
    intro: string[];
    /** The source of its Zod schema, which explains it. */
    schema: string;
    /** What an agent is told about this form. */
    rules: string[];
    write(app: AppDescription): Record<string, unknown>;
    /** `current` is the application to change, if there is one. */
    read(manifest: unknown, saved: SavedApps, current?: AppDescription): ReadResult;
}

const JsonSchema = JsonSchemaSchema;

/** The code between the markers of a region in this file, as an agent reads it. */
function sourceOf(region: string): string {
    const code = fs.readFileSync(new URL("../../src/manifests/forms.ts", import.meta.url), "utf8");
    return code.split(`// #region ${region}\n`)[1].split("// #endregion")[0].trim();
}

function problemsOf(error: z.ZodError, path = ""): string[] {
    return error.issues.flatMap((issue) => {
        if (issue.code === "invalid_union") {
            // The alternative that it comes closest to
            const [closest] = [...issue.unionErrors].sort((a, b) => a.issues.length - b.issues.length);
            return problemsOf(closest, path);
        }
        return `${[path, ...issue.path].filter(Boolean).join(".") || "manifest"}: ${issue.message}`;
    });
}

function finish(app: AppDescription, problems: string[]): ReadResult {
    if (app.parts.length === 0) {
        problems.push("The application has no view and no program.");
    }
    return problems.length > 0 ? { problems } : { app, problems: [] };
}

function grantOf({ tier, confirm }: PartGrant): PartGrant {
    return confirm ? { tier, confirm } : { tier };
}

/** Descriptions do not change what a document may hold. */
function withoutDescriptions(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(withoutDescriptions);
    }
    if (typeof value !== "object" || value === null) {
        return value;
    }

    const kept = Object.entries(value).filter(([key, v]) => !(key === "description" && typeof v === "string"));
    return Object.fromEntries(kept.map(([key, v]) => [key, withoutDescriptions(v)]));
}

// #region units
/** Something the units save. Code gets { read } from it at tier "read", and { read, write } at tier "write". */
const File = z.object({ purpose: z.string().min(1), file: JsonSchema }).strict();

/** A view, a background program, or logic that other units use. */
const Unit = z
    .object({
        purpose: z.string().min(1),
        /** "screen" for a view, "background" for everything else. */
        runs: z.enum(["screen", "background"]),
        /** All that its code can call, by name: capabilities, files and other units. */
        uses: z
            .record(
                z
                    .object({
                        /** One of the tiers offered. Can be left out if there is only one. */
                        tier: z.string().optional(),
                        /** Asks the user before every call. Only for calls that change something. */
                        confirm: z.enum(["none", "per_invocation", "typed_confirm"]).optional(),
                    })
                    .strict(),
            )
            .default({}),
        /** The names in `uses` that it cannot do without. The user can decline each of the others. */
        required: z.array(z.string()).default([]),
        /**
         * Views that appear inside this one. Its code does not get their data, so they are not in `uses`.
         * An app with several windows is a view of its own that shows them.
         */
        shows: z.array(z.string()).default([]),
        /** With an input, each user of the unit gets a run of its own. Without one, all follow the same run. */
        input: JsonSchema.optional(),
        /** A unit that others use needs one. */
        output: z.object({ shape: z.enum(["request", "stream"]), schema: JsonSchema }).strict().optional(),
    })
    .strict();

const Answer = z.object({ units: z.record(z.union([File, Unit])) }).strict();
// #endregion

type File = z.infer<typeof File>;
type Unit = z.infer<typeof Unit>;
type Units = Record<string, File | Unit>;

const FILE_TIERS: Record<string, StateAccess> = { read: "read", write: "read_write" };

/** The only tier of a capability that has one. It can be left out. */
function onlyTierOf(id: string): string | undefined {
    const tiers = Object.keys(OFFERS.find((offer) => offer.id === id)?.tiers ?? {});
    return tiers.length === 1 ? tiers[0] : undefined;
}

/** Units have no application around them, so the name of a part has to say what it belongs to. */
function unitIdOf(app: AppDescription, part: Part): string {
    return (part.app ? part.name : `${app.id}-${part.name}`).replaceAll("_", "-");
}

function usesOf(part: Part): Unit["uses"] {
    const capabilities = Object.entries(part.capabilities).map(([id, { tier, confirm }]) => [
        id,
        { ...(tier === onlyTierOf(id) ? {} : { tier }), ...(confirm ? { confirm } : {}) },
    ]);
    const files = Object.entries(part.state).map(([name, access]) => [name, { tier: access === "read" ? "read" : "write" }]);
    return Object.fromEntries([...capabilities, ...files, ...(part.units ?? []).map((id) => [id, {}])]);
}

function writeUnits(app: AppDescription): Units {
    const result: Units = {};
    const views = app.parts.filter((part) => part.kind === "view");

    // A view that shows the others, where an application contained only other applications
    if (views.length > 1 && app.parts.every((part) => part.app)) {
        const shows = views.map((part) => unitIdOf(app, part));
        result[app.id] = { purpose: app.purpose, runs: "screen", shows } as Unit;
    }

    for (const part of app.parts) {
        const uses = usesOf(part);
        result[unitIdOf(app, part)] = {
            purpose:
                app.parts.length === 1
                    ? app.purpose
                    : `${part.kind === "view" ? "The window" : "The background program"} for ${part.app ?? app.name}`,
            runs: part.kind === "view" ? "screen" : "background",
            uses,
            required: part.required ?? Object.keys(uses),
            ...(part.input ? { input: part.input } : {}),
            ...(part.output ? { output: part.output } : {}),
        } as Unit;
    }
    for (const [name, file] of Object.entries(app.state)) {
        result[name] = { purpose: `The ${name} for ${app.name}`, file };
    }
    return result;
}

/** Everything a unit reaches by following `next`, without itself unless it leads back there. */
function reachedFrom(id: string, next: (id: string) => string[]): Set<string> {
    const reached = new Set<string>();
    const open = [...next(id)];
    while (open.length > 0) {
        const found = open.pop()!;
        if (!reached.has(found)) {
            reached.add(found);
            open.push(...next(found));
        }
    }
    return reached;
}

const units: ManifestForm = {
    intro: [
        "You write the manifests of wyco units. The user reads each one to decide what the unit may do. Code is written later, by the same rules: a unit can use only what its own manifest lists.",
        "Reply with only the units that are new or changed, in one ```json block. The user's other units stay as they are.",
    ],
    schema: sourceOf("units"),
    rules: [
        "If the user has a unit that already gives what is needed, use or show that unit instead of writing it again.",
        "Keep private data and calls to the internet in separate units, unless one needs the other.",
    ],

    write: (app) => ({ units: writeUnits(app) }),

    read(value, saved, current) {
        const parsed = Answer.safeParse(value);
        if (!parsed.success) {
            return { problems: problemsOf(parsed.error) };
        }
        const answer: Units = parsed.data.units;

        // Copies make a new app beside the old ones. An app that the answer does not
        // mention is no part of the new one. Files do not count, since a copy may share them.
        const mentioned = new Set(
            Object.entries(answer).flatMap(([id, unit]) =>
                "file" in unit ? [] : [id, ...Object.keys(unit.uses), ...unit.shows],
            ),
        );
        const existing = Object.values(saved)
            .map((entry) => entry.app)
            .filter((app) => app.parts.some((part) => mentioned.has(unitIdOf(app, part))))
            .concat(current ?? []);
        const names = new Map(existing.flatMap((app) => app.parts.map((part) => [unitIdOf(app, part), part.name])));

        const before: Units = Object.assign({}, ...existing.map(writeUnits));
        const all: Record<string, Unit> = {};
        const state: Record<string, JsonSchema> = {};
        const problems: string[] = [];

        for (const [id, unit] of Object.entries({ ...before, ...answer })) {
            if (!("file" in unit)) {
                all[id] = unit;
                continue;
            }
            state[id] = unit.file;
            const old = before[id];
            if (old && !("file" in old && isDeepStrictEqual(withoutDescriptions(old.file), withoutDescriptions(unit.file)))) {
                problems.push(`${id}: there already is a "${id}" with a different schema.`);
            }
        }

        const usedUnits = (id: string) => Object.keys(all[id]?.uses ?? {}).filter((name) => all[name]);
        const shown = (id: string) => (all[id]?.shows ?? []).filter((name) => all[name]);
        const parts: Part[] = [];

        for (const [id, unit] of Object.entries(all)) {
            const part: Part = {
                name: names.get(id) ?? id,
                kind: unit.runs === "screen" ? "view" : "watcher",
                capabilities: {},
                state: {},
                units: usedUnits(id),
                required: unit.required ?? [],
            };

            for (const [name, { tier, confirm }] of Object.entries(unit.uses ?? {})) {
                const tiers = state[name]
                    ? Object.keys(FILE_TIERS)
                    : Object.keys(OFFERS.find((offer) => offer.id === name)?.tiers ?? {});

                const chosen = tier ?? (tiers.length === 1 ? tiers[0] : "");

                if (all[name]) {
                    if (!all[name].output) {
                        problems.push(`${id}.uses: the unit "${name}" has no output.`);
                    }
                } else if (state[name] && FILE_TIERS[chosen]) {
                    part.state[name] = FILE_TIERS[chosen];
                } else if (!state[name] && chosen) {
                    part.capabilities[name] = grantOf({ tier: chosen, confirm });
                } else {
                    problems.push(
                        tiers.length > 0
                            ? `${id}.uses: say which tier of "${name}": ${tiers.join(", ")}.`
                            : `${id}.uses: there is no capability, file or unit "${name}".`,
                    );
                }
            }

            for (const name of part.required!.filter((name) => !unit.uses?.[name])) {
                problems.push(`${id}.required: "${name}" is not in uses.`);
            }
            for (const name of unit.shows ?? []) {
                if (all[name]?.runs !== "screen") {
                    problems.push(`${id}.shows: there is no view "${name}".`);
                }
            }
            if (reachedFrom(id, usedUnits).has(id)) {
                problems.push(`${id}.uses: it leads back to itself.`);
            }
            if (reachedFrom(id, shown).has(id)) {
                problems.push(`${id}.shows: it leads back to itself.`);
            }

            part.through = [...reachedFrom(id, usedUnits)].flatMap((other) => Object.keys(all[other].uses ?? {}));
            // A view that only shows others has no access to compare
            if (!unit.shows?.length || Object.keys(unit.uses ?? {}).length > 0) {
                parts.push(part);
            }
        }

        const app: AppDescription = {
            id: current?.id ?? Object.keys(answer)[0] ?? "",
            name: "",
            purpose: "",
            state,
            parts,
            screens: Object.keys(all).filter(
                (id) => all[id].runs === "screen" && !Object.keys(all).some((other) => shown(other).includes(id)),
            ),
        };
        return finish(app, problems);
    },
};

export const MANIFEST_FORMS: Record<string, ManifestForm> = {
    units,
};
