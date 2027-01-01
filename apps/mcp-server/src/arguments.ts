/** What is used here of the JSON Schema for a tool's arguments. */
interface ArgumentsSchema {
    properties?: Record<string, { type?: string }>;
    required?: readonly string[];
}

/**
 * Models sometimes leave out a field, and hear which one. Or they write an object as text, with everything in
 * it escaped once more. Most of that text can be read. If not, an agent has to hear it in one sentence.
 */
export function readArguments(
    args: Record<string, unknown>,
    { properties = {}, required = [] }: ArgumentsSchema,
): Record<string, unknown> {
    const missing = required.filter((name) => args[name] === undefined);
    if (missing.length > 0) {
        throw new Error(`${missing.map((name) => `"${name}"`).join(" and ")} is missing. Nothing was done.`);
    }
    return Object.fromEntries(
        Object.entries(args).map(([name, value]) => {
            const type = properties[name]?.type;
            const isWrapped = typeof value === "string" && (type === "object" || type === "array");
            return [name, isWrapped ? unwrap(name, value, type) : value];
        }),
    );
}

function unwrap(name: string, text: string, type: "object" | "array"): unknown {
    const value = parse(text);
    if (typeof value !== "object" || value === null || Array.isArray(value) !== (type === "array")) {
        throw new Error(`"${name}" has to be an ${type}, and not text. Nothing was done.`);
    }
    return value;
}

function parse(text: string): unknown {
    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
}
