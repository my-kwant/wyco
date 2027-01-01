import { capabilityExportName, returnsNothing, type JsonSchema, type UnitManifest } from "@wyco/core";
import { usesBySource, type CapabilityUse, type ChangedDevice, type DescribedEnvironment } from "../gate/environments.js";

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
    if (!constraints) {
        return structuredClone(base);
    }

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
            if (typeof r === "string") {
                req.add(r);
            }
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
    if (lines.length === 0) {
        return "";
    }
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

    if (type === "string") {
        return "string";
    }
    if (type === "number" || type === "integer") {
        return "number";
    }
    if (type === "boolean") {
        return "boolean";
    }
    if (type === "null") {
        return "null";
    }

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

/** What the type of a function doesn't say about it, and its source may not either. */
function behaviourOf(use: CapabilityUse, runs: UnitManifest["runs"], device?: ChangedDevice): string[] {
    if (use.start !== undefined) {
        const reading = "This only reads: it sends null while the unit doesn't run, and never starts it.";
        return [use.start ? reading : `${reading} To start it from your code, plan it with "start": true.`];
    }
    if (use.shape === "request") {
        const once = "Answers once, when you subscribe, and not again when it changes.";
        return [device ? `${once} To say whether what you set is still on, use inControl() instead.` : once];
    }
    if (device && use.shape === "action" && runs === "background") {
        return [`Once you end, ${device.name} goes back to how it was, so don't put it back yourself.`];
    }
    return [];
}

const OPTIONAL_DOC = "Undefined if the user has turned it off.";

const STARTING_DOC =
    "Runs it for as long as you are subscribed. It can interrupt other apps, so call this when the user wants it, and not when you open.";

function isInputOptional({ type = "object", required }: JsonSchema): boolean {
    return type === "object" && !(Array.isArray(required) && required.length > 0);
}

/**
 * Generates ambient `.d.ts` declarations of all that a unit can use, from its resolved environment.
 * Descriptions and the bounds of a schema become JSDoc. A saved environment has no descriptions, so
 * its declarations have the same types and bounds without them.
 */
export function generateDeclarations({ runs, capabilities, devices, input, output }: DescribedEnvironment): string {
    const blocks: string[] = [];

    if (input) {
        blocks.push(`/** What your default export is given. */\ntype Input = ${jsonSchemaToTsType(input)};`);
    }
    if (output) {
        blocks.push(
            `/** What the Observable that your default export returns sends. */\ntype Output = ${jsonSchemaToTsType(output.schema)};`,
        );
    }

    for (const [source, uses] of usesBySource(capabilities)) {
        const decls: string[] = [];
        const device = devices.find((other) => other.source === source);
        if (device || uses.some((use) => use.shape !== "action")) {
            decls.push(`    import type { Observable } from "rxjs";`);
        }

        for (const use of uses) {
            const fnName = capabilityExportName(use.id, source);
            const { user, unit } = use.input_limits;
            const input = mergeConstraintSchemas(mergeConstraintSchemas(use.input_schema, user), unit);

            // One that following doesn't start
            const isProgram = use.start !== undefined;
            const description = [
                use.description,
                ...behaviourOf(use, runs, device),
                ...(use.optional ? [OPTIONAL_DOC] : []),
            ]
                .filter(Boolean)
                .join("\n");

            const extraTags = [`@shape ${use.shape}`];
            if (use.asks_when) {
                extraTags.push(`@asks_when ${use.asks_when}`);
            }
            extraTags.push(`@tier ${use.tier}`);
            if (use.labels.length > 0) {
                extraTags.push(`@labels ${use.labels.join(", ")}`);
            }
            if (use.max_calls_per_minute !== undefined) {
                extraTags.push(`@rateLimit ${use.max_calls_per_minute}/min`);
            }
            const fnDoc = renderJsDoc(
                buildJsDocLines({ description }, extraTags),
                "    ",
            );

            const inputTs = jsonSchemaToTsType(input, "    ");
            const opt = isInputOptional(input) ? "?" : "";
            const outputTs = jsonSchemaToTsType(use.output_schema, "    ");
            let retTs = `Observable<${outputTs}${isProgram ? " | null" : ""}>`;
            if (use.shape === "action") {
                retTs = returnsNothing(use) ? "Promise<void>" : `Promise<${outputTs}>`;
            }

            const signature = `(input${opt}: ${inputTs})`;
            const start = `start(): Observable<${jsonSchemaToTsType(use.output_schema, "        ")}>;`;
            const startDoc = `/** ${STARTING_DOC} */`;
            if (use.optional) {
                const type = use.start
                    ? `{\n        ${signature}: ${retTs};\n        ${startDoc}\n        ${start}\n    }`
                    : `(${signature} => ${retTs})`;
                decls.push(`${fnDoc}    export const ${fnName}: ${type} | undefined;`);
                continue;
            }
            decls.push(`${fnDoc}    export function ${fnName}${signature}: ${retTs};`);
            if (use.start) {
                decls.push(`    export namespace ${fnName} {\n        ${startDoc}\n        function ${start}\n    }`);
            }
        }

        if (device) {
            const declare = (name: string, description: string) => {
                const doc = renderJsDoc(buildJsDocLines({ description }), "    ");
                decls.push(`${doc}    export function ${name}(): Observable<boolean>;`);
            };
            declare(
                "inControl",
                `Sends whether what you set is still on: true while you are in control of ${device.name}, and false ` +
                    "once another app is. This only tells you, and never asks for it.",
            );
            declare(
                "takeControl",
                `The same, but it also asks for ${device.name}, and gives it back as it was once you unsubscribe. Your ` +
                    "first change asks by itself, so you only need this to give it back before you end.",
            );
        }

        blocks.push(`declare module "@wyco/${source}" {\n${decls.join("\n\n")}\n}`);
    }

    // React 18 -> 19 compatibility shim so generated views using `: JSX.Element` typecheck cleanly
    if (runs === "screen") {
        blocks.push(
            [
                `declare namespace JSX {`,
                `    type Element = import("react").JSX.Element;`,
                `}`,
            ].join("\n"),
        );
    }

    return blocks.join("\n\n");
}
