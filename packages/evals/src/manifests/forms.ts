/**
 * Four ways to write the same application manifest, for finding out which one a model gets
 * right. Each form can be written from, and read into, one neutral description.
 *
 * - `split`: what docs/design.md planned before. An application lists its capabilities, and each
 *   component lists again which ones it may use.
 * - `used_by`: each capability and saved document names the components that use it.
 * - `nested`: as `used_by`, but with one view and one program at most. An application that needs
 *   more contains other applications.
 * - `units`: what docs/remodel.md proposes. Every view and program has a manifest of its own, and
 *   can use others, and so does every file. An answer lists only the ones that are new or changed.
 *
 * `used_by` and `units` can be explained with the source of their Zod schema, comments included.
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
    /** The inner application it belongs to, in the nested form. */
    app?: string;
    capabilities: Record<string, PartGrant>;
    /** Keyed by the document, which has a longer name if it belongs to an inner application. */
    state: Record<string, StateAccess>;

    // The rest is for units only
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
    /** Granted to the application but used by no part. */
    unused?: string[];
    /** Views that no other view shows. Only units can show each other. */
    screens?: string[];
}

/** Applications the user already has. A nested manifest can refer to them. */
export type SavedApps = Record<string, { revision: number; app: AppDescription }>;

export type ReadResult = { app: AppDescription; problems: [] } | { app?: undefined; problems: string[] };

export interface ManifestForm {
    /** What is written and how to reply, if it is not one application. */
    intro?: string[];
    /** The source of its Zod schema, if that explains it. */
    schema?: string;
    /** What an agent is told about this form. */
    rules: string[];
    write(app: AppDescription): Record<string, unknown>;
    /** `current` is the application to change, if there is one. */
    read(manifest: unknown, saved: SavedApps, current?: AppDescription): ReadResult;
}

const RUNTIME = { view: "browser_iframe", watcher: "deno_worker" } as const;

const About = {
    id: z.string().min(1),
    name: z.string().min(1),
    version: z.string().min(1),
    purpose: z.string().min(1),
};

const Grant = z
    .object({
        id: z.string().min(1),
        tier: z.string().min(1),
        confirm: ConfirmationModeSchema.optional(),
        max_calls_per_minute: z.number().int().positive().optional(),
    })
    .strict();

const Access = z.enum(["read", "read_write"]);
const Runtime = z.enum([RUNTIME.view, RUNTIME.watcher]);
const UsedGrant = Grant.extend({ used_by: z.array(z.string().min(1)).min(1) }).strict();
const UsedDocument = z.object({ schema: JsonSchemaSchema, used_by: z.record(Access).default({}) }).strict();

const SplitManifest = z
    .object({
        ...About,
        capabilities: z.array(Grant),
        state: z.record(z.object({ schema: JsonSchemaSchema }).strict()).default({}),
        components: z.record(
            z
                .object({
                    title: z.string().optional(),
                    entry: z.string().min(1),
                    runtime: Runtime,
                    allowed_capabilities: z.array(z.string().min(1)).default([]),
                    allowed_state: z.record(Access).default({}),
                })
                .strict(),
        ),
    })
    .strict();

const JsonSchema = JsonSchemaSchema;

// #region used_by
const UsedByManifest = z
    .object({
        id: z.string().min(1),
        name: z.string().min(1),
        version: z.string().min(1),
        purpose: z.string().min(1),
        capabilities: z.array(
            z
                .object({
                    id: z.string().min(1),
                    /** One of the tiers that the capability offers. */
                    tier: z.string().min(1),
                    /** The names of the components that may use it. */
                    used_by: z.array(z.string().min(1)).min(1),
                    /** Asks the user before every call. Only for calls that change something. */
                    confirm: z.enum(["none", "per_invocation", "typed_confirm"]).optional(),
                    max_calls_per_minute: z.number().int().positive().optional(),
                })
                .strict(),
        ),
        /** The documents that the application saves. Components share information only through them. */
        state: z
            .record(
                z
                    .object({
                        schema: JsonSchema,
                        /** Which components may use it, by their name. */
                        used_by: z.record(z.enum(["read", "read_write"])).default({}),
                    })
                    .strict(),
            )
            .default({}),
        /** By name. There can be several views and programs. */
        components: z.record(
            z
                .object({
                    title: z.string().optional(),
                    /** "<name>.tsx" for a view, "<name>.ts" for a program. */
                    entry: z.string().min(1),
                    /** "browser_iframe" for a view, "deno_worker" for a background program. */
                    runtime: z.enum(["browser_iframe", "deno_worker"]),
                })
                .strict(),
        ),
    })
    .strict();
// #endregion

interface NestedManifest {
    id: string;
    name: string;
    version: string;
    purpose: string;
    capabilities: z.infer<typeof UsedGrant>[];
    state: Record<string, z.infer<typeof UsedDocument>>;
    components: { view?: { title?: string }; watcher?: { title?: string } };
    apps: Record<string, InnerApp>;
}

interface InnerApp {
    from?: { app: string; revision: number };
    manifest?: NestedManifest;
    state: Record<string, string>;
}

const NestedComponent = z.object({ title: z.string().optional() }).strict();

const NestedManifest: z.ZodType<NestedManifest, z.ZodTypeDef, unknown> = z.lazy(() =>
    z
        .object({
            ...About,
            capabilities: z.array(UsedGrant).default([]),
            state: z.record(UsedDocument).default({}),
            components: z
                .object({ view: NestedComponent.optional(), watcher: NestedComponent.optional() })
                .strict()
                .default({}),
            apps: z
                .record(
                    z
                        .object({
                            from: z.object({ app: z.string(), revision: z.number().int() }).strict().optional(),
                            manifest: NestedManifest.optional(),
                            state: z.record(z.string()).default({}),
                        })
                        .strict(),
                )
                .default({}),
        })
        .strict(),
);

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

function aboutOf({ id, name, purpose }: AppDescription) {
    return { id, name, version: "1.0.0", purpose };
}

function findDuplicates(grants: { id: string }[], where = ""): string[] {
    const ids = grants.map((grant) => grant.id);
    const repeated = new Set(ids.filter((id, i) => ids.indexOf(id) !== i));
    return [...repeated].map((id) => `${where}capabilities: "${id}" is listed twice.`);
}

/** Every capability that some part uses, with the parts that do. */
function grantsOf(parts: Part[]): { id: string; grant: PartGrant; users: Part[] }[] {
    const ids = [...new Set(parts.flatMap((part) => Object.keys(part.capabilities)))];
    return ids.map((id) => {
        const users = parts.filter((part) => part.capabilities[id]);
        return { id, grant: grantOf(users[0].capabilities[id]), users };
    });
}

/** Which of these parts use a document, and how. */
function usersOfDocument(parts: Part[], document: string, nameOf: (part: Part) => string) {
    const users = parts.filter((part) => part.state[document]);
    return Object.fromEntries(users.map((part) => [nameOf(part), part.state[document]]));
}

/** Gives each component the capabilities and documents that name it. */
function readUsedBy(
    manifest: { capabilities: z.infer<typeof UsedGrant>[]; state: Record<string, z.infer<typeof UsedDocument>> },
    parts: Map<string, Part>,
    documentId: (name: string) => string,
    where = "",
): string[] {
    const problems = findDuplicates(manifest.capabilities, where);
    const known = [...parts.keys()].join(", ") || "none";

    for (const grant of manifest.capabilities) {
        for (const user of grant.used_by) {
            const part = parts.get(user);
            if (part) {
                part.capabilities[grant.id] = grantOf(grant);
            } else {
                problems.push(`${where}capabilities: "${grant.id}" is used by "${user}", which is not a component here. Components: ${known}.`);
            }
        }
    }

    for (const [name, document] of Object.entries(manifest.state)) {
        for (const [user, access] of Object.entries(document.used_by)) {
            const part = parts.get(user);
            if (part) {
                part.state[documentId(name)] = access;
            } else {
                problems.push(`${where}state: "${name}" is used by "${user}", which is not a component here. Components: ${known}.`);
            }
        }
    }

    return problems;
}

const SHARED_RULES = {
    grant: "tier is one of the tiers the capability offers. confirm is optional, and only for calls that change something: 'none', 'per_invocation' (ask the user every time) or 'typed_confirm'. max_calls_per_minute is optional.",
    runtime: "runtime is 'browser_iframe' for a view (entry '<name>.tsx') or 'deno_worker' for a background program (entry '<name>.ts'). title is optional.",
    state: "state holds the documents the application saves. Components share information only through them. schema is a JSON Schema.",
};

const split: ManifestForm = {
    rules: [
        "Top-level keys, and no others: id, name, version, purpose, capabilities, state (optional), components.",
        `capabilities[]: { id, tier, confirm?, max_calls_per_minute? }. ${SHARED_RULES.grant}`,
        `state: { <document>: { schema } }. ${SHARED_RULES.state}`,
        `components: { <name>: { title?, entry, runtime, allowed_capabilities, allowed_state } }. There can be several views and programs. ${SHARED_RULES.runtime}`,
        "allowed_capabilities lists the ids that component may use. Each must also be in capabilities.",
        "allowed_state: { <document>: 'read' | 'read_write' }.",
    ],

    write(app) {
        const grants = grantsOf(app.parts).map(({ id, grant }) => ({ id, ...grant }));
        const components = app.parts.map((part) => [
            part.name,
            {
                entry: part.kind === "view" ? `${part.name}.tsx` : `${part.name}.ts`,
                runtime: RUNTIME[part.kind],
                allowed_capabilities: Object.keys(part.capabilities),
                allowed_state: part.state,
            },
        ]);
        const state = Object.entries(app.state).map(([name, schema]) => [name, { schema }]);

        return {
            ...aboutOf(app),
            capabilities: grants,
            state: Object.fromEntries(state),
            components: Object.fromEntries(components),
        };
    },

    read(value) {
        const parsed = SplitManifest.safeParse(value);
        if (!parsed.success) return { problems: problemsOf(parsed.error) };

        const manifest = parsed.data;
        const problems = findDuplicates(manifest.capabilities);
        const grants = new Map(manifest.capabilities.map((grant) => [grant.id, grant]));
        const parts: Part[] = [];

        for (const [name, component] of Object.entries(manifest.components)) {
            const part: Part = {
                name,
                kind: component.runtime === RUNTIME.view ? "view" : "watcher",
                capabilities: {},
                state: component.allowed_state,
            };

            for (const id of component.allowed_capabilities) {
                const grant = grants.get(id);
                if (grant) {
                    part.capabilities[id] = grantOf(grant);
                } else {
                    problems.push(`components.${name}: "${id}" is not in capabilities.`);
                }
            }

            for (const document of Object.keys(component.allowed_state)) {
                if (!manifest.state[document]) {
                    problems.push(`components.${name}: "${document}" is not in state.`);
                }
            }
            parts.push(part);
        }

        const used = new Set(parts.flatMap((part) => Object.keys(part.capabilities)));
        const app: AppDescription = {
            id: manifest.id,
            name: manifest.name,
            purpose: manifest.purpose,
            state: Object.fromEntries(Object.entries(manifest.state).map(([name, { schema }]) => [name, schema])),
            parts,
            unused: [...grants.keys()].filter((id) => !used.has(id)),
        };
        return finish(app, problems);
    },
};

const usedBy: ManifestForm = {
    rules: [
        "Top-level keys, and no others: id, name, version, purpose, capabilities, state (optional), components.",
        `capabilities[]: { id, tier, used_by, confirm?, max_calls_per_minute? }. used_by lists the names of the components that may use it. ${SHARED_RULES.grant}`,
        `state: { <document>: { schema, used_by: { <component>: 'read' | 'read_write' } } }. ${SHARED_RULES.state}`,
        `components: { <name>: { title?, entry, runtime } }. There can be several views and programs. ${SHARED_RULES.runtime}`,
    ],

    write(app) {
        const grants = grantsOf(app.parts).map(({ id, grant, users }) => ({
            id,
            ...grant,
            used_by: users.map((part) => part.name),
        }));
        const state = Object.entries(app.state).map(([name, schema]) => [
            name,
            { schema, used_by: usersOfDocument(app.parts, name, (part) => part.name) },
        ]);
        const components = app.parts.map((part) => [
            part.name,
            {
                entry: part.kind === "view" ? `${part.name}.tsx` : `${part.name}.ts`,
                runtime: RUNTIME[part.kind],
            },
        ]);

        return {
            ...aboutOf(app),
            capabilities: grants,
            state: Object.fromEntries(state),
            components: Object.fromEntries(components),
        };
    },

    read(value) {
        const parsed = UsedByManifest.safeParse(value);
        if (!parsed.success) return { problems: problemsOf(parsed.error) };

        const manifest = parsed.data;
        const parts = new Map<string, Part>();
        for (const [name, component] of Object.entries(manifest.components)) {
            const kind = component.runtime === RUNTIME.view ? "view" : "watcher";
            parts.set(name, { name, kind, capabilities: {}, state: {} });
        }

        const problems = readUsedBy(manifest, parts, (name) => name);
        const app: AppDescription = {
            id: manifest.id,
            name: manifest.name,
            purpose: manifest.purpose,
            state: Object.fromEntries(Object.entries(manifest.state).map(([name, { schema }]) => [name, schema])),
            parts: [...parts.values()],
        };
        return finish(app, problems);
    },
};

/** Descriptions do not change what a document may hold. */
function withoutDescriptions(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(withoutDescriptions);
    if (typeof value !== "object" || value === null) return value;

    const kept = Object.entries(value).filter(([key, v]) => !(key === "description" && typeof v === "string"));
    return Object.fromEntries(kept.map(([key, v]) => [key, withoutDescriptions(v)]));
}

function writeNested(app: AppDescription): Record<string, unknown> {
    const own = app.parts.filter((part) => !part.app);
    const innerNames = [...new Set(app.parts.flatMap((part) => part.app ?? []))];

    // A document belongs to the inner application that alone uses it, and otherwise to this one
    const usersOf = (document: string) =>
        new Set(app.parts.filter((part) => part.state[document]).map((part) => part.app ?? ""));
    const belongsTo = (document: string, inner: string) =>
        usersOf(document).size === 1 && usersOf(document).has(inner);

    const state = Object.entries(app.state)
        .filter(([name]) => !innerNames.some((inner) => belongsTo(name, inner)))
        .map(([name, schema]) => [name, { schema, used_by: usersOfDocument(own, name, (part) => part.kind) }]);

    const apps = innerNames.map((inner) => {
        const parts = app.parts.filter((part) => part.app === inner).map((part) => ({ ...part, app: undefined }));
        const documents = Object.entries(app.state).filter(([name]) => usersOf(name).has(inner));
        const shared = documents.filter(([name]) => !belongsTo(name, inner)).map(([name]) => [name, name]);

        return [
            inner,
            {
                manifest: writeNested({
                    id: inner,
                    name: inner,
                    purpose: `The ${inner} part`,
                    state: Object.fromEntries(documents),
                    parts,
                }),
                ...(shared.length > 0 ? { state: Object.fromEntries(shared) } : {}),
            },
        ];
    });

    return {
        ...aboutOf(app),
        capabilities: grantsOf(own).map(({ id, grant, users }) => ({
            id,
            ...grant,
            used_by: users.map((part) => part.kind),
        })),
        state: Object.fromEntries(state),
        components: Object.fromEntries(own.map((part) => [part.kind, {}])),
        ...(apps.length > 0 ? { apps: Object.fromEntries(apps) } : {}),
    };
}

/** Reads one application and those inside it. `shared` maps its documents to the outer ones. */
function readNested(
    manifest: NestedManifest,
    path: string[],
    shared: Record<string, string>,
    saved: SavedApps,
): { app: AppDescription; problems: string[] } {
    const where = path.length > 0 ? `apps.${path.join(".apps.")}: ` : "";
    const documentId = (name: string) => shared[name] ?? [...path, name].join("/");

    const parts = new Map<string, Part>();
    for (const kind of ["view", "watcher"] as const) {
        if (manifest.components[kind]) {
            const name = [...path, kind].join("/");
            parts.set(kind, { name, kind, app: path.join("/") || undefined, capabilities: {}, state: {} });
        }
    }

    const problems = readUsedBy(manifest, parts, documentId, where);
    const app: AppDescription = {
        id: manifest.id,
        name: manifest.name,
        purpose: manifest.purpose,
        state: Object.fromEntries(Object.entries(manifest.state).map(([name, { schema }]) => [documentId(name), schema])),
        parts: [...parts.values()],
    };

    for (const [name, inner] of Object.entries(manifest.apps)) {
        const at = `apps.${[...path, name].join(".apps.")}`;

        if (Boolean(inner.from) === Boolean(inner.manifest)) {
            problems.push(`${at}: give either from or manifest.`);
            continue;
        }

        let innerManifest = inner.manifest;
        if (inner.from) {
            const original = saved[inner.from.app];
            if (original?.revision !== inner.from.revision) {
                const others = Object.entries(saved).map(([id, app]) => `${id} revision ${app.revision}`);
                problems.push(`${at}: there is no other app "${inner.from.app}" with revision ${inner.from.revision}. Other apps: ${others.join(", ") || "none"}.`);
                continue;
            }
            innerManifest = NestedManifest.parse(writeNested(original.app));
        }

        const mapped: Record<string, string> = {};
        for (const [document, outer] of Object.entries(inner.state)) {
            const innerSchema = innerManifest!.state[document]?.schema;
            const outerSchema = manifest.state[outer]?.schema;

            if (!innerSchema) {
                problems.push(`${at}.state: "${document}" is not in the state of the inner application.`);
            } else if (!outerSchema) {
                problems.push(`${at}.state: "${outer}" is not in the state of the outer application.`);
            } else if (!isDeepStrictEqual(withoutDescriptions(innerSchema), withoutDescriptions(outerSchema))) {
                problems.push(`${at}.state: "${document}" and "${outer}" have different schemas.`);
            } else {
                mapped[document] = documentId(outer);
            }
        }

        const result = readNested(innerManifest!, [...path, name], mapped, saved);
        problems.push(...result.problems);
        app.parts.push(...result.app.parts);
        app.state = { ...result.app.state, ...app.state };
    }

    return { app, problems };
}

const nested: ManifestForm = {
    rules: [
        "Top-level keys, and no others: id, name, version, purpose, capabilities, state (optional), components, apps (optional).",
        "components: { view?: { title? }, watcher?: { title? } }. An application has at most one view and one background program (watcher).",
        `capabilities[]: { id, tier, used_by, confirm?, max_calls_per_minute? }. used_by lists 'view', 'watcher' or both. ${SHARED_RULES.grant}`,
        `state: { <document>: { schema, used_by: { view?: 'read' | 'read_write', watcher?: 'read' | 'read_write' } } }. ${SHARED_RULES.state}`,
        "apps: { <name>: { from | manifest, state? } }. An application that needs more than one view or program contains other applications. Write a new one as manifest, a complete manifest of its own that lists the capabilities it uses. Use another application the user already has with from: { app: <id>, revision: <number> }, without copying its manifest. When you add to an application, its id, components and state stay where they are, and only the new part goes into apps.",
        "An inner application keeps its own documents unless you connect them: its state maps a document of the inner application to a document in the state of this one, as { <inner document>: <outer document> }. Both need the same schema. Connect two inner applications to the same outer document to share it.",
    ],

    write: writeNested,

    read(value, saved) {
        const parsed = NestedManifest.safeParse(value);
        if (!parsed.success) return { problems: problemsOf(parsed.error) };

        const { app, problems } = readNested(parsed.data, [], {}, saved);
        return finish(app, problems);
    },
};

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
        if (!parsed.success) return { problems: problemsOf(parsed.error) };
        const answer: Units = parsed.data.units;

        // Copies make a new app beside the old ones, in every form. An app that the answer does not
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
                    if (!all[name].output) problems.push(`${id}.uses: the unit "${name}" has no output.`);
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
                if (all[name]?.runs !== "screen") problems.push(`${id}.shows: there is no view "${name}".`);
            }
            if (reachedFrom(id, usedUnits).has(id)) problems.push(`${id}.uses: it leads back to itself.`);
            if (reachedFrom(id, shown).has(id)) problems.push(`${id}.shows: it leads back to itself.`);

            part.through = [...reachedFrom(id, usedUnits)].flatMap((other) => Object.keys(all[other].uses ?? {}));
            // A view that only shows others has no access to compare
            if (!unit.shows?.length || Object.keys(unit.uses ?? {}).length > 0) parts.push(part);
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

/** Today's form, explained with its schema. */
const usedByZod: ManifestForm = { ...usedBy, schema: sourceOf("used_by"), rules: [] };

export const MANIFEST_FORMS: Record<string, ManifestForm> = {
    split,
    used_by: usedBy,
    used_by_zod: usedByZod,
    nested,
    units,
};
