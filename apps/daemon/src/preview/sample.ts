import type { JsonSchema } from "@wyco/core";

/** When made-up times start. */
export const START = Date.UTC(2026, 0, 5, 9);
const HOUR = 3_600_000;

/** Uneven steps in [0, 1], so made-up numbers draw a line that moves. */
const WAVE = [0.35, 0.6, 0.45, 0.8, 0.55, 0.7, 0.25, 0.5];

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Makes up a value that fits a JSON Schema. The same `n` always gives the same value, and
 * neighbouring `n` give different ones. Built from the schema alone, never from real data.
 */
export function sampleFor(schema: JsonSchema, n = 0, name = "value"): unknown {
    if ("const" in schema) {
        return schema.const;
    }
    if (Array.isArray(schema.enum) && schema.enum.length > 0) {
        return schema.enum[n % schema.enum.length];
    }

    const option = firstOption(schema);
    if (option) {
        return sampleFor(option, n, name);
    }

    switch (typeOf(schema)) {
        case "object":
            return sampleObject(schema, n, name);
        case "array":
            return sampleArray(schema, n, name);
        case "number":
            return Math.round(sampleNumber(schema, n, name) * 10) / 10;
        case "integer":
            return Math.round(sampleNumber(schema, n, name));
        case "boolean":
            return n % 2 === 0;
        case "null":
            return null;
        case "string":
            return sampleString(schema, n, name);
        default:
            return `${name} ${n + 1}`;
    }
}

/** The first alternative of `anyOf` or `oneOf` that is not null. */
function firstOption(schema: JsonSchema): JsonSchema | undefined {
    for (const options of [schema.anyOf, schema.oneOf]) {
        if (!Array.isArray(options)) {
            continue;
        }

        const option = options.filter(isObject).find((o) => o.type !== "null");
        if (option) {
            return option;
        }
    }
    return undefined;
}

function typeOf(schema: JsonSchema): unknown {
    if (Array.isArray(schema.type)) {
        return schema.type.find((type) => type !== "null");
    }
    if (schema.type === undefined && isObject(schema.properties)) {
        return "object";
    }
    return schema.type;
}

function sampleObject(schema: JsonSchema, n: number, name: string): Record<string, unknown> {
    const out: Record<string, unknown> = {};

    const properties = isObject(schema.properties) ? schema.properties : {};
    for (const [key, property] of Object.entries(properties)) {
        out[key] = sampleFor(isObject(property) ? property : {}, n, key);
    }

    if (isObject(schema.additionalProperties)) {
        for (const i of [1, 2]) {
            out[`key${i}`] = sampleFor(schema.additionalProperties, n + i, name);
        }
    }

    return out;
}

function sampleArray(schema: JsonSchema, n: number, name: string): unknown[] {
    const min = typeof schema.minItems === "number" ? schema.minItems : 0;
    const max = typeof schema.maxItems === "number" ? schema.maxItems : 6;
    const length = Math.max(min, Math.min(6, max));

    const items = isObject(schema.items) ? schema.items : {};
    const itemName = name.replace(/s$/, "");
    return Array.from({ length }, (_, i) => sampleFor(items, n + i, itemName));
}

function sampleNumber(schema: JsonSchema, n: number, name: string): number {
    const hint = `${name} ${String(schema.description ?? "")}`;

    const isTime = /timestamp|unix|datetime|\bat$/i.test(hint);
    if (isTime && typeof schema.minimum !== "number") {
        const milliseconds = START + n * HOUR;
        return /ms|milli/i.test(hint) ? milliseconds : milliseconds / 1000;
    }

    const min = Number(schema.minimum ?? schema.exclusiveMinimum ?? 0);
    const max = Number(schema.maximum ?? schema.exclusiveMaximum ?? min + 100);
    return min + (max - min) * WAVE[n % WAVE.length];
}

function sampleString(schema: JsonSchema, n: number, name: string): string {
    let text = sampleText(schema, n, name);

    if (typeof schema.minLength === "number") {
        text = text.padEnd(schema.minLength, "x");
    }
    if (typeof schema.maxLength === "number") {
        text = text.slice(0, schema.maxLength);
    }
    return text;
}

function sampleText(schema: JsonSchema, n: number, name: string): string {
    const hint = `${name} ${String(schema.format ?? "")} ${String(schema.description ?? "")}`;
    const time = new Date(START + n * HOUR).toISOString();

    if (schema.format === "date") {
        return time.slice(0, 10);
    }
    if (/date-time|iso 8601|\btime\b|\bdate\b|(At|Time|Date)\b/.test(hint)) {
        return time;
    }
    if (/\b(uri|url)\b/i.test(hint)) {
        return `https://example.com/${n + 1}`;
    }
    if (/\bemail\b/i.test(hint)) {
        return `person${n + 1}@example.com`;
    }

    // "firstName" becomes "First Name 1"
    const words = name.replace(/([a-z])([A-Z])/g, "$1 $2");
    return `${words.charAt(0).toUpperCase()}${words.slice(1)} ${n + 1}`;
}
