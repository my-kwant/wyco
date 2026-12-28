import { capabilityExportName, isAction, type ComponentName, type JsonSchema } from "@wyco/core";
import { usesBySource, type DescribedEnvironment } from "../gate/environments.js";

function isPlainObject(v: unknown): v is Record<string, unknown> {
    return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Merges a user/manifest `input_constraints` overlay into a base JSON Schema for display
 * and `.d.ts` JSDoc generation. Never check an input against the result: tighter bounds win, but
 * a `pattern`, `enum` or `const` replaces the one before, and other keywords are left out.
 */
export function mergeConstraintSchemas(
    base: JsonSchema,
    constraints?: JsonSchema,
): JsonSchema {
    if (!constraints) return structuredClone(base);

    const out: JsonSchema = { ...structuredClone(base) };

    if (typeof constraints.description === "string") {
        out.description = out.description
            ? `${String(out.description)} (${constraints.description})`
            : constraints.description;
    }

    if (typeof constraints.minimum === "number") {
        out.minimum =
            typeof out.minimum === "number"
                ? Math.max(out.minimum, constraints.minimum)
                : constraints.minimum;
    }
    if (typeof constraints.maximum === "number") {
        out.maximum =
            typeof out.maximum === "number"
                ? Math.min(out.maximum, constraints.maximum)
                : constraints.maximum;
    }
    if (typeof constraints.minLength === "number") {
        out.minLength =
            typeof out.minLength === "number"
                ? Math.max(out.minLength, constraints.minLength)
                : constraints.minLength;
    }
    if (typeof constraints.maxLength === "number") {
        out.maxLength =
            typeof out.maxLength === "number"
                ? Math.min(out.maxLength, constraints.maxLength)
                : constraints.maxLength;
    }
    if (typeof constraints.pattern === "string") {
        out.pattern = constraints.pattern;
    }
    if (Array.isArray(constraints.enum)) {
        out.enum = constraints.enum;
    }
    if ("const" in constraints) {
        out.const = constraints.const;
    }
    if ("default" in constraints) {
        out.default = constraints.default;
    }

    if (isPlainObject(constraints.properties)) {
        const mergedProps: Record<string, unknown> = isPlainObject(out.properties)
            ? { ...(out.properties as Record<string, unknown>) }
            : {};
        for (const [k, v] of Object.entries(constraints.properties)) {
            if (isPlainObject(v)) {
                const baseProp = isPlainObject(mergedProps[k]) ? mergedProps[k] : {};
                mergedProps[k] = mergeConstraintSchemas(baseProp, v);
            }
        }
        out.properties = mergedProps;
    }

    if (Array.isArray(constraints.required)) {
        const req = new Set<string>(Array.isArray(out.required) ? (out.required as string[]) : []);
        for (const r of constraints.required) {
            if (typeof r === "string") req.add(r);
        }
        out.required = [...req];
    }

    return out;
}

function buildJsDocLines(schema: JsonSchema, extraTags: readonly string[] = []): string[] {
    const lines: string[] = [];
    if (typeof schema.description === "string" && schema.description.trim().length > 0) {
        for (const l of schema.description.trim().split("\n")) {
            lines.push(l.trim());
        }
    }

    const numericTags: Array<[string, string]> = [
        ["minimum", "@minimum"],
        ["maximum", "@maximum"],
        ["exclusiveMinimum", "@exclusiveMinimum"],
        ["exclusiveMaximum", "@exclusiveMaximum"],
        ["minLength", "@minLength"],
        ["maxLength", "@maxLength"],
        ["minItems", "@minItems"],
        ["maxItems", "@maxItems"],
        ["multipleOf", "@multipleOf"],
    ];
    for (const [key, tag] of numericTags) {
        if (typeof schema[key] === "number") {
            lines.push(`${tag} ${schema[key]}`);
        }
    }
    if (typeof schema.pattern === "string") {
        lines.push(`@pattern ${schema.pattern}`);
    }
    if (typeof schema.format === "string") {
        lines.push(`@format ${schema.format}`);
    }
    if ("default" in schema && schema.default !== undefined) {
        lines.push(`@default ${JSON.stringify(schema.default)}`);
    }

    for (const t of extraTags) {
        lines.push(t);
    }
    return lines;
}

function renderJsDoc(lines: readonly string[], indent: string): string {
    if (lines.length === 0) return "";
    if (lines.length === 1) {
        return `${indent}/** ${lines[0]} */\n`;
    }
    return `${indent}/**\n${lines.map((l) => `${indent} * ${l}`).join("\n")}\n${indent} */\n`;
}

/**
 * Converts a JSON Schema into a strict TypeScript type string, embedding
 * `.describe()` and non-type bounds (`@minimum`, `@maximum`, `@pattern`, `@default`)
 * as standard JSDoc comments on object properties.
 */
export function jsonSchemaToTsType(schema: JsonSchema, indent = ""): string {
    if ("const" in schema) {
        return JSON.stringify(schema.const);
    }
    if (Array.isArray(schema.enum) && schema.enum.length > 0) {
        return schema.enum.map((v) => JSON.stringify(v)).join(" | ");
    }
    if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
        return schema.anyOf
            .filter(isPlainObject)
            .map((s) => jsonSchemaToTsType(s, indent))
            .join(" | ");
    }
    if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
        return schema.oneOf
            .filter(isPlainObject)
            .map((s) => jsonSchemaToTsType(s, indent))
            .join(" | ");
    }

    const type = schema.type;
    if (Array.isArray(type)) {
        return type
            .map((t) => jsonSchemaToTsType({ ...schema, type: t }, indent))
            .join(" | ");
    }

    if (type === "string") return "string";
    if (type === "number" || type === "integer") return "number";
    if (type === "boolean") return "boolean";
    if (type === "null") return "null";

    if (type === "array") {
        const itemType = isPlainObject(schema.items)
            ? jsonSchemaToTsType(schema.items, indent)
            : "unknown";
        return `Array<${itemType}>`;
    }

    if (type === "object" || isPlainObject(schema.properties)) {
        const props = isPlainObject(schema.properties)
            ? (schema.properties as Record<string, unknown>)
            : {};
        const entries = Object.entries(props);
        if (entries.length === 0) {
            return "Record<string, never>";
        }

        const required = new Set<string>(
            Array.isArray(schema.required) ? (schema.required as string[]) : [],
        );
        const childIndent = `${indent}    `;
        const body = entries
            .map(([key, propVal]) => {
                const propSchema = isPlainObject(propVal) ? propVal : {};
                const doc = renderJsDoc(buildJsDocLines(propSchema), childIndent);
                const opt = required.has(key) ? "" : "?";
                const safeKey = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(key) ? key : JSON.stringify(key);
                const tsType = jsonSchemaToTsType(propSchema, childIndent);
                return `${doc}${childIndent}${safeKey}${opt}: ${tsType};`;
            })
            .join("\n");

        return `{\n${body}\n${indent}}`;
    }

    return "unknown";
}

function isInputOptional(schema: JsonSchema): boolean {
    const required = Array.isArray(schema.required) ? schema.required : [];
    return required.length === 0;
}

export interface GeneratedComponentEnvironment {
    component: ComponentName;
    dts: string;
    outputHarness?: string;
}

/**
 * Generates `@wyco/*` ambient `.d.ts` declarations for one component from its resolved environment.
 * Descriptions and the bounds of a schema become JSDoc. A saved environment has no descriptions, so
 * its declarations have the same types and bounds without them.
 */
export function generateComponentEnvironment(
    environment: DescribedEnvironment,
): GeneratedComponentEnvironment {
    const { component, capabilities, streams, props_schema, output_schema } = environment;
    const blocks: string[] = [];

    for (const [source, uses] of usesBySource(capabilities)) {
        const decls: string[] = [];
        if (uses.some((use) => !isAction(use))) {
            decls.push(`    import type { Observable } from "rxjs";`);
        }

        for (const use of uses) {
            const fnName = capabilityExportName(use.id, source);
            const { user, app } = use.input_limits;
            const input = mergeConstraintSchemas(mergeConstraintSchemas(use.input_schema, user), app);

            const extraTags = [`@shape ${use.shape}`, `@effect ${use.effect}`, `@tier ${use.tier}`];
            if (use.labels.length > 0) {
                extraTags.push(`@labels ${use.labels.join(", ")}`);
            }
            if (use.max_calls_per_minute !== undefined) {
                extraTags.push(`@rateLimit ${use.max_calls_per_minute}/min`);
            }
            const fnDoc = renderJsDoc(
                buildJsDocLines({ description: use.description }, extraTags),
                "    ",
            );

            const inputTs = jsonSchemaToTsType(input, "    ");
            const opt = isInputOptional(input) ? "?" : "";
            const outputTs = jsonSchemaToTsType(use.output_schema, "    ");
            let retTs = `Observable<${outputTs}>`;
            if (use.shape === "fire") {
                retTs = "Promise<void>";
            } else if (isAction(use)) {
                retTs = `Promise<${outputTs}>`;
            }

            decls.push(`${fnDoc}    export function ${fnName}(input${opt}: ${inputTs}): ${retTs};`);
        }

        blocks.push(`declare module "@wyco/${source}" {\n${decls.join("\n\n")}\n}`);
    }

    // What a view gets from the app itself: the program's streams, and its props
    const appDecls: string[] = [];
    if (streams.length > 0) {
        appDecls.push(`    import type { Observable } from "rxjs";`);
    }
    for (const { id, schema } of streams) {
        appDecls.push(
            `    /** Live hot stream emitted by the ${id} component. Subscribe directly; do not invoke. */\n    export const ${id}$: Observable<${jsonSchemaToTsType(schema, "    ")}>;`,
        );
    }
    if (props_schema) {
        appDecls.push(
            `    /** Validated agent-supplied props passed to your default-exported View component. */\n    export type ViewProps = ${jsonSchemaToTsType(props_schema, "    ")};`,
        );
    }
    if (appDecls.length > 0) {
        blocks.push(`declare module "@wyco/app" {\n${appDecls.join("\n\n")}\n}`);
    }

    // Built-in `@wyco/core` utilities
    blocks.push(
        [
            `declare module "@wyco/core" {`,
            `    /** Send a local notification to the Trusted Shell (rate-limited by daemon). */`,
            `    export function notify(level: "info" | "warn" | "alert", message: string): void;`,
            `}`,
        ].join("\n"),
    );

    // React 18 -> 19 compatibility shim so generated views using `: JSX.Element` typecheck cleanly
    if (component === "view") {
        blocks.push(
            [
                `declare namespace JSX {`,
                `    type Element = import("react").JSX.Element;`,
                `}`,
            ].join("\n"),
        );
    }

    const dts = blocks.join("\n\n");

    if (output_schema) {
        const outputTs = jsonSchemaToTsType(output_schema, "");
        const outputHarness = [
            `import type { Observable } from "rxjs";`,
            `import watcher from "./watcher";`,
            `type WatcherOutput = ${outputTs};`,
            `const _assertOutput: Observable<WatcherOutput> = watcher;`,
            `void _assertOutput;`,
        ].join("\n");
        return { component, dts, outputHarness };
    }

    return { component, dts };
}
