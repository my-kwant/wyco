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

export function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Adds to `chosen` what a path leads to in a value, or in each item of a list. Fails closed: where there
 * is no such path, nothing is copied.
 */
function pick(value: unknown, chosen: unknown, path: readonly PathSegment[]): unknown {
    if (value === null || value === undefined) {
        return null;
    }
    if (Array.isArray(value)) {
        const before: unknown[] = Array.isArray(chosen) ? chosen : [];
        return value.map((item, i) => pick(item, before[i], path));
    }

    const target = isPlainObject(chosen) ? chosen : {};
    const [head, ...rest] = path;
    if (!head || !isPlainObject(value) || !Object.hasOwn(value, head.key)) {
        return target;
    }

    const { key, isArray } = head;
    const part = value[key];
    if (isArray && part !== null && !Array.isArray(part)) {
        return target;
    }
    if (rest.length === 0) {
        target[key] = structuredClone(part);
    } else if (Array.isArray(part) || isPlainObject(part)) {
        const picked = pick(part, Object.hasOwn(target, key) ? target[key] : undefined, rest) as object;
        // An object with none of the chosen fields is left out: that it is there was not chosen
        if (Array.isArray(part) || Object.keys(picked).length > 0) {
            target[key] = picked;
        }
    }
    return target;
}

/**
 * Fail-closed disclosure projection at the daemon gate.
 * - `{ reduce: "full" }` returns a deep clone of the payload.
 * - `{ reduce: "count" }` returns `{ count: number }` (array length, object key count, or 0/1).
 * - `{ reduce: "exists" }` returns `{ exists: boolean }`.
 * - `{ fields: [...] }` projects objects, also within lists, strictly to listed paths.
 *   Unknown or missing paths are omitted. Null stays null, and other non-objects fail closed to `{}`.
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

    let chosen: unknown;
    for (const field of tier.fields) {
        chosen = pick(value, chosen, parseFieldPath(field));
    }
    return chosen;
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

/**
 * What a value can be, if its schema gives a choice, such as "a list or null". Null isn't one of them,
 * because no field can be chosen from it: whoever asks says what becomes of it.
 */
function alternativesIn(schema: JsonSchema): JsonSchema[] | null {
    const { anyOf, oneOf = anyOf, ...rest } = schema;
    let options: unknown = oneOf;
    if (Array.isArray(schema.type)) {
        options = schema.type.map((type) => ({ type }));
    } else if (isPlainObject(schema.properties)) {
        // They only say more about these properties
        return null;
    }
    return Array.isArray(options)
        ? options.filter(isPlainObject).filter(({ type }) => type !== "null").map((option) => ({ ...rest, ...option }))
        : null;
}

function mayBeNull({ type, anyOf, oneOf }: JsonSchema): boolean {
    const options = [anyOf, oneOf].flat().filter(isPlainObject);
    return [type].flat().includes("null") || options.some(mayBeNull);
}

/** Whether what the tier leaves of a part can have no fields. */
function mayBeEmpty({ type, properties, anyOf, required }: JsonSchema): boolean {
    if (type === "array") {
        return false;
    }
    return Array.isArray(anyOf) && !properties ? anyOf.some(mayBeEmpty) : !required;
}

function projectObjectSchema(schema: JsonSchema, trie: FieldTrie): JsonSchema {
    if (trie.leaf) {
        return structuredClone(schema);
    }

    const alternatives = alternativesIn(schema)?.map((option) => projectObjectSchema(option, trie));
    if (alternatives) {
        return alternatives.length > 1 ? { anyOf: alternatives } : (alternatives[0] ?? {});
    }

    if (schema.type === "array" && isPlainObject(schema.items)) {
        return {
            ...schema,
            items: projectOrNull(schema.items, trie),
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
        // A part that is null or has none of the chosen fields is left out, unless the tier passes it on whole
        const isAlwaysThere = (key: string) => {
            const next = nextProps[key] as JsonSchema;
            return trie.children.get(key)!.leaf || !(mayBeNull(srcProps[key] as JsonSchema) || mayBeEmpty(next));
        };
        const nextRequired = srcRequired.filter((key) => Object.hasOwn(nextProps, key) && isAlwaysThere(key));

        const out: JsonSchema = {
            ...schema,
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

    // Nothing says that it has fields, so nothing can be said about what is passed on
    return {};
}

/** For a whole answer or an item of a list: where that is null, null is passed on. */
function projectOrNull(schema: JsonSchema, trie: FieldTrie): JsonSchema {
    const projected = projectObjectSchema(schema, trie);
    return mayBeNull(schema) ? { anyOf: [projected, { type: "null" }] } : projected;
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

    return projectOrNull(outputSchema, buildFieldTrie(tier.fields));
}
