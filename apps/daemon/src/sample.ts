import type { JsonSchema } from "@wyco/core";

const isObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);

const START = Date.UTC(2026, 0, 5, 9);
const HOUR = 3_600_000;

/** Uneven steps in [0, 1], so made-up numbers draw a line that moves. */
const wave = (n: number) => [0.35, 0.6, 0.45, 0.8, 0.55, 0.7, 0.25, 0.5][n % 8];

/**
 * Makes up a value that fits a JSON Schema. The same `n` always gives the same value, and
 * neighbouring `n` give different ones. Built from the schema alone, never from real data.
 */
export function sampleFor(schema: JsonSchema, n = 0, name = "value"): unknown {
    if ("const" in schema) return schema.const;
    if (Array.isArray(schema.enum) && schema.enum.length > 0) {
        return schema.enum[n % schema.enum.length];
    }
    for (const key of ["anyOf", "oneOf"] as const) {
        const options = schema[key];
        if (Array.isArray(options)) {
            const option = options.filter(isObject).find((o) => o.type !== "null");
            if (option) return sampleFor(option, n, name);
        }
    }
    const type = Array.isArray(schema.type)
        ? schema.type.find((t) => t !== "null")
        : (schema.type ?? (isObject(schema.properties) ? "object" : undefined));

    switch (type) {
        case "object": {
            const out: Record<string, unknown> = {};
            for (const [key, prop] of Object.entries(isObject(schema.properties) ? schema.properties : {})) {
                out[key] = sampleFor(isObject(prop) ? prop : {}, n, key);
            }
            if (isObject(schema.additionalProperties)) {
                for (const i of [1, 2]) {
                    out[`key${i}`] = sampleFor(schema.additionalProperties, n + i, name);
                }
            }
            return out;
        }
        case "array": {
            const min = typeof schema.minItems === "number" ? schema.minItems : 0;
            const max = typeof schema.maxItems === "number" ? schema.maxItems : 6;
            const items = isObject(schema.items) ? schema.items : {};
            return Array.from({ length: Math.max(min, Math.min(6, max)) }, (_, i) =>
                sampleFor(items, n + i, name.replace(/s$/, "")),
            );
        }
        case "number":
        case "integer": {
            const hint = `${name} ${String(schema.description ?? "")}`;
            let value: number;
            if (typeof schema.minimum !== "number" && /timestamp|unix|datetime|\bat$/i.test(hint)) {
                value = START + n * HOUR;
                if (!/ms|milli/i.test(hint)) value /= 1000;
            } else {
                const min = Number(schema.minimum ?? schema.exclusiveMinimum ?? 0);
                const max = Number(schema.maximum ?? schema.exclusiveMaximum ?? min + 100);
                value = min + (max - min) * wave(n);
            }
            return type === "integer" ? Math.round(value) : Math.round(value * 10) / 10;
        }
        case "boolean":
            return n % 2 === 0;
        case "null":
            return null;
        case "string": {
            const hint = `${name} ${String(schema.format ?? "")} ${String(schema.description ?? "")}`;
            const time = new Date(START + n * HOUR).toISOString();
            let text = `${name.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, (c) => c.toUpperCase())} ${n + 1}`;
            if (schema.format === "date") text = time.slice(0, 10);
            else if (/date-time|iso 8601|\btime\b|\bdate\b|(At|Time|Date)\b/.test(hint)) text = time;
            else if (/\b(uri|url)\b/i.test(hint)) text = `https://example.com/${n + 1}`;
            else if (/\bemail\b/i.test(hint)) text = `person${n + 1}@example.com`;
            if (typeof schema.minLength === "number") text = text.padEnd(schema.minLength, "x");
            return typeof schema.maxLength === "number" ? text.slice(0, schema.maxLength) : text;
        }
        default:
            return `${name} ${n + 1}`;
    }
}
