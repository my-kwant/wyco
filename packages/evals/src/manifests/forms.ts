/**
 * Three ways to write the same application manifest, for finding out which one a model gets
 * right. Each form can be written from, and read into, one neutral description.
 *
 * - `split`: what docs/design.md planned before. An application lists its capabilities, and each
 *   component lists again which ones it may use.
 * - `used_by`: each capability and saved document names the components that use it.
 * - `nested`: as `used_by`, but with one view and one program at most. An application that needs
 *   more contains other applications.
 */
import { isDeepStrictEqual } from "node:util";
import { ConfirmationModeSchema, JsonSchemaSchema, type ConfirmationMode, type JsonSchema } from "@wyco/core";
import { z } from "zod";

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
}

export interface AppDescription {
    id: string;
    name: string;
    purpose: string;
    state: Record<string, JsonSchema>;
    parts: Part[];
    /** Granted to the application but used by no part. */
    unused?: string[];
}

/** Applications the user already has. A nested manifest can refer to them. */
export type SavedApps = Record<string, { revision: number; app: AppDescription }>;

export type ReadResult = { app: AppDescription; problems: [] } | { app?: undefined; problems: string[] };

export interface ManifestForm {
    /** What an agent is told about this form. */
    rules: string[];
    write(app: AppDescription): Record<string, unknown>;
    read(manifest: unknown, saved: SavedApps): ReadResult;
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

const UsedByManifest = z
    .object({
        ...About,
        capabilities: z.array(UsedGrant),
        state: z.record(UsedDocument).default({}),
        components: z.record(
            z.object({ title: z.string().optional(), entry: z.string().min(1), runtime: Runtime }).strict(),
        ),
    })
    .strict();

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

function problemsOf(error: z.ZodError, path = ""): string[] {
    return error.issues.map((issue) => `${[path, ...issue.path].filter(Boolean).join(".") || "manifest"}: ${issue.message}`);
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
    grant: "tier is one of the tiers the capability offers. confirm is optional: 'none', 'per_invocation' (ask the user every time) or 'typed_confirm'. max_calls_per_minute is optional.",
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

export const MANIFEST_FORMS: Record<string, ManifestForm> = { split, used_by: usedBy, nested };
