/** What is used here of the JSON Schema for a tool's arguments. */
interface ArgumentsSchema {
    properties?: Record<string, { type?: string }>;
}

/**
 * Models sometimes write an object as text, with everything in it escaped once more. Most of that text can
 * be read. If not, an agent has to hear it in one sentence.
 */
export function readArguments(args: Record<string, unknown>, { properties = {} }: ArgumentsSchema): Record<string, unknown> {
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
