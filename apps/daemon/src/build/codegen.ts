import {
    capabilityExportName,
    isAction,
    type ApplicationManifest,
    type CapabilityDescriptor,
    type JsonSchema,
} from "@wyco/core";
import { projectJsonSchema } from "../gate/projector.js";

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
    component: "view" | "watcher";
    dts: string;
    outputHarness?: string;
}

/**
 * Generates component-scoped `@wyco/*` ambient `.d.ts` declarations from a validated
 * `ApplicationManifest` + capability registry.
 * - Only exposes capabilities listed in the component's `allowed_capabilities`.
 * - Narrows output types to each grant's disclosure tier (`FieldMask`/reducer).
 * - Preserves descriptions and Zod/JSON Schema bounds as standard JSDoc.
 */
export function generateComponentEnvironment(
    manifest: ApplicationManifest,
    componentName: "view" | "watcher",
    registry: ReadonlyMap<string, CapabilityDescriptor>,
): GeneratedComponentEnvironment {
    const comp = manifest.components[componentName];
    if (!comp) {
        throw new Error(`Manifest "${manifest.id}" has no "${componentName}" component`);
    }

    const grantsById = new Map(manifest.capabilities.map((g) => [g.id, g]));
    const byServer = new Map<
        string,
        Array<{ cap: CapabilityDescriptor; grant: (typeof manifest.capabilities)[number] }>
    >();

    for (const capId of comp.allowed_capabilities) {
        const cap = registry.get(capId);
        if (!cap) {
            throw new Error(`Capability "${capId}" not found in registry`);
        }
        const grant = grantsById.get(capId);
        if (!grant) {
            throw new Error(`Capability "${capId}" missing from manifest capabilities[]`);
        }
        if (!(grant.tier in cap.tiers)) {
            throw new Error(`Capability "${capId}" does not define tier "${grant.tier}"`);
        }
        const list = byServer.get(cap.server_id) ?? [];
        list.push({ cap, grant });
        byServer.set(cap.server_id, list);
    }

    const blocks: string[] = [];

    for (const [serverId, items] of byServer.entries()) {
        const needsObservable = items.some(({ cap }) => !isAction(cap));
        const decls: string[] = [];
        if (needsObservable) {
            decls.push(`    import type { Observable } from "rxjs";`);
        }

        for (const { cap, grant } of items) {
            const fnName = capabilityExportName(cap.id, cap.server_id);
            const mergedInput = mergeConstraintSchemas(cap.input_schema, grant.input_constraints);
            const projectedOutput = projectJsonSchema(cap.output_schema, cap.tiers[grant.tier]);

            const extraTags = [`@shape ${cap.shape}`, `@effect ${cap.effect}`, `@tier ${grant.tier}`];
            if (cap.labels.length > 0) {
                extraTags.push(`@labels ${cap.labels.join(", ")}`);
            }
            if (grant.max_calls_per_minute !== undefined) {
                extraTags.push(`@rateLimit ${grant.max_calls_per_minute}/min`);
            }
            const fnDoc = renderJsDoc(
                buildJsDocLines({ description: cap.description }, extraTags),
                "    ",
            );

            const inputTs = jsonSchemaToTsType(mergedInput, "    ");
            const opt = isInputOptional(mergedInput) ? "?" : "";
            const outputTs = jsonSchemaToTsType(projectedOutput, "    ");
            let retTs = `Observable<${outputTs}>`;
            if (cap.shape === "fire") {
                retTs = "Promise<void>";
            } else if (isAction(cap)) {
                retTs = `Promise<${outputTs}>`;
            }

            decls.push(`${fnDoc}    export function ${fnName}(input${opt}: ${inputTs}): ${retTs};`);
        }

        blocks.push(`declare module "@wyco/${serverId}" {\n${decls.join("\n\n")}\n}`);
    }

    // Sibling watcher streams & optional ViewProps for views (`@wyco/app`)
    if (componentName === "view" && manifest.components.view) {
        const appDecls: string[] = [];
        const hasStreams =
            (manifest.components.view.allowed_streams?.length ?? 0) > 0 &&
            manifest.components.watcher !== undefined;

        if (hasStreams) {
            appDecls.push(`    import type { Observable } from "rxjs";`);
            const watcherOutTs = jsonSchemaToTsType(
                manifest.components.watcher!.output_schema,
                "    ",
            );
            for (const streamId of manifest.components.view.allowed_streams ?? []) {
                appDecls.push(
                    `    /** Live hot stream emitted by the ${streamId} component. Subscribe directly; do not invoke. */\n    export const ${streamId}$: Observable<${watcherOutTs}>;`,
                );
            }
        }

        if (manifest.components.view.props_schema) {
            const propsTs = jsonSchemaToTsType(manifest.components.view.props_schema, "    ");
            appDecls.push(
                `    /** Validated agent-supplied props passed to your default-exported View component. */\n    export type ViewProps = ${propsTs};`,
            );
        }

        if (appDecls.length > 0) {
            blocks.push(`declare module "@wyco/app" {\n${appDecls.join("\n\n")}\n}`);
        }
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
    if (componentName === "view") {
        blocks.push(
            [
                `declare namespace JSX {`,
                `    type Element = import("react").JSX.Element;`,
                `}`,
            ].join("\n"),
        );
    }

    const dts = blocks.join("\n\n");

    if (componentName === "watcher" && manifest.components.watcher) {
        const outputTs = jsonSchemaToTsType(manifest.components.watcher.output_schema, "");
        const outputHarness = [
            `import type { Observable } from "rxjs";`,
            `import watcher from "./watcher";`,
            `type WatcherOutput = ${outputTs};`,
            `const _assertOutput: Observable<WatcherOutput> = watcher;`,
            `void _assertOutput;`,
        ].join("\n");
        return {
            component: "watcher",
            dts,
            outputHarness,
        };
    }

    return {
        component: componentName,
        dts,
    };
}
