/**
 * Splits what another program writes into lines, for the "data" event of a stream. Node's `readline`
 * also ends a line at U+2028 and U+2029, which JSON allows within a text. What follows the last line
 * break is dropped: every message ends with one.
 */
export function lineReader(onLine: (line: string) => void): (chunk: string | Uint8Array) => void {
    const decoder = new TextDecoder();
    let rest = "";
    return (chunk) => {
        const text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
        const [first, ...more] = text.split(/[\r\n]/);
        rest += first;
        for (const next of more) {
            const line = rest.trim();
            rest = next;
            if (line) {
                onLine(line);
            }
        }
    };
}

/** The JSON-RPC message in a line, or null if it holds none. A stray `null` is JSON too. */
export function parseMessage(line: string): Record<string, unknown> | null {
    try {
        const message: unknown = JSON.parse(line);
        const isObject = typeof message === "object" && !Array.isArray(message);
        return isObject ? (message as Record<string, unknown> | null) : null;
    } catch {
        return null;
    }
}
