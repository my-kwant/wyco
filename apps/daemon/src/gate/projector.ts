import type { DisclosureTierSpec, JsonSchema } from "@wyco/core";

interface PathSegment {
    key: string;
    isArray: boolean;
}

export function parseFieldPath(pathExpr: string): PathSegment[] {
    return pathExpr
        .split(".")
        .filter((s) => s.length > 0)
        .map((seg) => {
            if (seg.endsWith("[]")) {
                return { key: seg.slice(0, -2), isArray: true };
            }
            return { key: seg, isArray: false };
        });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Inserts a projected leaf value into `target` following `segments`.
 * Fails closed: if a path doesn't exist in `source`, nothing is copied.
 */
function pickPath(
    source: unknown,
    target: Record<string, unknown>,
    segments: readonly PathSegment[],
): void {
    if (segments.length === 0 || !isPlainObject(source)) return;

    const [head, ...rest] = segments;
    if (!(head.key in source)) return;

    const val = source[head.key];

    if (head.isArray) {
        if (!Array.isArray(val)) return;
        if (rest.length === 0) {
            target[head.key] = structuredClone(val);
            return;
        }
        const existing = Array.isArray(target[head.key])
            ? (target[head.key] as unknown[])
            : val.map(() => ({}));
        for (let i = 0; i < val.length; i++) {
            const elemTarget = isPlainObject(existing[i])
                ? (existing[i] as Record<string, unknown>)
                : {};
            pickPath(val[i], elemTarget, rest);
            existing[i] = elemTarget;
        }
        target[head.key] = existing;
        return;
    }

    if (rest.length === 0) {
        target[head.key] = structuredClone(val);
        return;
    }

    if (Array.isArray(val)) {
        // Implicit array projection when a nested path passes through an array without explicit []
        const existing = Array.isArray(target[head.key])
            ? (target[head.key] as unknown[])
            : val.map(() => ({}));
        for (let i = 0; i < val.length; i++) {
            const elemTarget = isPlainObject(existing[i])
                ? (existing[i] as Record<string, unknown>)
                : {};
            pickPath(val[i], elemTarget, rest);
            existing[i] = elemTarget;
        }
        target[head.key] = existing;
        return;
    }

    if (!isPlainObject(val)) return;

    const nestedTarget = isPlainObject(target[head.key])
        ? (target[head.key] as Record<string, unknown>)
        : {};
    pickPath(val, nestedTarget, rest);
    if (Object.keys(nestedTarget).length > 0) {
        target[head.key] = nestedTarget;
    }
}

function projectObjectWithFields(
    source: Record<string, unknown>,
    parsedPaths: readonly PathSegment[][],
): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const segments of parsedPaths) {
        pickPath(source, out, segments);
    }
    return out;
}

/**
 * Fail-closed disclosure projection at the daemon gate.
 * - `{ reduce: "full" }` returns a deep clone of the payload.
 * - `{ reduce: "count" }` returns `{ count: number }` (array length, object key count, or 0/1).
 * - `{ reduce: "exists" }` returns `{ exists: boolean }`.
 * - `{ fields: [...] }` projects objects (and top-level arrays element-wise) strictly to listed paths.
 *   Unknown or missing paths are omitted; non-objects fail closed to `{}` / `[]`.
 */
export function projectValue(value: unknown, tier: DisclosureTierSpec): unknown {
    if ("reduce" in tier) {
        switch (tier.reduce) {
            case "full":
                return structuredClone(value);
            case "exists": {
                const exists =
                    value !== null &&
                    value !== undefined &&
                    (Array.isArray(value)
                        ? value.length > 0
                        : typeof value === "string"
                          ? value.length > 0
                          : isPlainObject(value)
                            ? Object.keys(value).length > 0
                            : Boolean(value));
                return { exists };
            }
            case "count": {
                const count =
                    value === null || value === undefined
                        ? 0
                        : Array.isArray(value)
                          ? value.length
                          : isPlainObject(value)
                            ? Object.keys(value).length
                            : 1;
                return { count };
            }
        }
    }

    const parsedPaths = tier.fields.map(parseFieldPath);

    if (Array.isArray(value)) {
        return value.map((item) =>
            isPlainObject(item) ? projectObjectWithFields(item, parsedPaths) : {},
        );
    }

    if (isPlainObject(value)) {
        return projectObjectWithFields(value, parsedPaths);
    }

    // Fail-closed: primitives cannot be field-projected without leaking raw value
    return {};
}

interface FieldTrie {
    leaf: boolean;
    children: Map<string, FieldTrie>;
}

function buildFieldTrie(fields: readonly string[]): FieldTrie {
    const root: FieldTrie = { leaf: false, children: new Map() };
    for (const field of fields) {
        let cursor = root;
        for (const seg of parseFieldPath(field)) {
            let child = cursor.children.get(seg.key);
            if (!child) {
                child = { leaf: false, children: new Map() };
                cursor.children.set(seg.key, child);
            }
            cursor = child;
        }
        cursor.leaf = true;
    }
    return root;
}

function projectObjectSchema(schema: JsonSchema, trie: FieldTrie): JsonSchema {
    if (trie.leaf) {
        return structuredClone(schema);
    }

    if (schema.type === "array" && isPlainObject(schema.items)) {
        return {
            ...schema,
            items: projectObjectSchema(schema.items, trie),
        };
    }

    if (schema.type === "object" || isPlainObject(schema.properties)) {
        const srcProps = isPlainObject(schema.properties)
            ? (schema.properties as Record<string, unknown>)
            : {};
        const nextProps: Record<string, unknown> = {};

        for (const [key, childTrie] of trie.children.entries()) {
            const propSchema = srcProps[key];
            if (isPlainObject(propSchema)) {
                nextProps[key] = projectObjectSchema(propSchema, childTrie);
            }
        }

        const srcRequired = Array.isArray(schema.required)
            ? (schema.required as string[])
            : [];
        const nextRequired = srcRequired.filter((k) => k in nextProps);

        const out: JsonSchema = {
            ...schema,
            type: "object",
            properties: nextProps,
            additionalProperties: false,
        };
        if (nextRequired.length > 0) {
            out.required = nextRequired;
        } else {
            delete out.required;
        }
        return out;
    }

    return { type: "object", properties: {}, additionalProperties: false };
}

/**
 * Projects a capability's JSON Schema output_schema down to the granted disclosure tier
 * while preserving descriptions and validation bounds on surviving fields.
 */
export function projectJsonSchema(
    outputSchema: JsonSchema,
    tier: DisclosureTierSpec,
): JsonSchema {
    if ("reduce" in tier) {
        switch (tier.reduce) {
            case "full":
                return structuredClone(outputSchema);
            case "exists":
                return {
                    type: "object",
                    properties: {
                        exists: {
                            type: "boolean",
                            description: "Whether matching data exists (reduced tier)",
                        },
                    },
                    required: ["exists"],
                    additionalProperties: false,
                };
            case "count":
                return {
                    type: "object",
                    properties: {
                        count: {
                            type: "integer",
                            minimum: 0,
                            description: "Count of items (reduced tier)",
                        },
                    },
                    required: ["count"],
                    additionalProperties: false,
                };
        }
    }

    const trie = buildFieldTrie(tier.fields);
    return projectObjectSchema(outputSchema, trie);
}
