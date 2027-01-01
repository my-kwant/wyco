export interface ToolCall {
    id: string;
    type: "function";
    /** `arguments` is JSON, as the model wrote it. */
    function: { name: string; arguments: string };
}

export type ChatMessage =
    | { role: "system" | "user"; content: string }
    | { role: "assistant"; content: string; tool_calls?: ToolCall[] }
    | { role: "tool"; tool_call_id: string; content: string };

/** A tool that the model may call. `parameters` is a JSON Schema. */
export interface ToolSpec {
    name: string;
    description: string;
    parameters: object;
}

/** Where a model is, and which one. */
export interface ModelServer {
    baseUrl: string;
    model: string;
    apiKey?: string;
}

/** The model couldn't be reached, or wasn't ready. That says nothing about how well it does. */
export class ModelAwayError extends Error {}

/** The model was there, but couldn't go on. `messages` is all that it was sent, so that one can see why. */
export class EndedEarlyError extends Error {
    constructor(
        cause: unknown,
        readonly messages: ChatMessage[],
    ) {
        super(cause instanceof Error ? cause.message : String(cause), { cause });
    }
}

/** What a proxy answers while there is no model behind it. */
const AWAY = [502, 503, 504];

export interface ChatCompletionOptions extends ModelServer {
    messages: ChatMessage[];
    tools?: ToolSpec[];
    temperature?: number;
    topP?: number;
    topK?: number;
    maxTokens?: number;
    timeoutMs?: number;
}

export interface ChatCompletionResult {
    model: string;
    rawContent: string;
    content: string;
    reasoning: string | null;
    toolCalls: ToolCall[];
    latencyMs: number;
    promptTokens: number | null;
    completionTokens: number | null;
    totalTokens: number | null;
    tokensPerSec: number | null;
    finishReason: string | null;
}

export async function resolveModel(
    baseUrl: string,
    configuredModel?: string,
    apiKey?: string,
): Promise<string> {
    if (configuredModel && configuredModel.trim().length > 0) {
        return configuredModel.trim();
    }

    const headers: Record<string, string> = {};
    if (apiKey) {
        headers.Authorization = `Bearer ${apiKey}`;
    }

    const res = await fetch(`${baseUrl.replace(/\/$/, "")}/models`, {
        headers,
        signal: AbortSignal.timeout(10_000),
    }).catch((err: Error) => {
        throw new ModelAwayError(`No model answers at ${baseUrl}: ${reasonOf(err)}`);
    });
    if (!res.ok) {
        throw new Error(`GET ${baseUrl}/models failed: ${res.status} ${await res.text()}`);
    }

    const body = (await res.json()) as { data?: Array<{ id?: string }> };
    const firstId = body.data?.[0]?.id;
    if (!firstId) {
        throw new Error(`No models returned by ${baseUrl}/models`);
    }
    return firstId;
}

export async function isAnswering({ baseUrl, apiKey }: Omit<ModelServer, "model">): Promise<boolean> {
    try {
        return Boolean(await resolveModel(baseUrl, undefined, apiKey));
    } catch {
        return false;
    }
}

/** Strip <think>...</think> reasoning blocks if the model emits them inline. */
export function splitReasoning(raw: string): { content: string; reasoning: string | null } {
    const thinkMatches = [...raw.matchAll(/<think>([\s\S]*?)<\/think>/gi)];
    if (thinkMatches.length === 0) {
        // Handle unclosed <think> tag if max_tokens cut off mid-thought
        const openIdx = raw.search(/<think>/i);
        if (openIdx !== -1) {
            return {
                content: raw.slice(0, openIdx).trim(),
                reasoning: raw.slice(openIdx + "<think>".length).trim(),
            };
        }
        return { content: raw.trim(), reasoning: null };
    }

    const reasoning = thinkMatches.map((m) => m[1].trim()).join("\n\n");
    const content = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
    return { content, reasoning };
}

/** Extract the best fenced code block (or raw trimmed body if unfenced). */
export function extractCodeBlock(text: string, preferredLangs: readonly string[] = []): string {
    const blocks = [...text.matchAll(/```([a-zA-Z0-9_-]*)\s*\n([\s\S]*?)```/g)].map((m) => ({
        lang: (m[1] ?? "").toLowerCase(),
        body: m[2].trim(),
    }));

    if (blocks.length === 0) {
        // Handle truncated response with an unclosed opening fence (```tsx\n...)
        const unclosed = text.match(/```[a-zA-Z0-9_-]*\s*\n([\s\S]*)$/);
        if (unclosed) {
            return unclosed[1].trim();
        }
        return text.trim();
    }

    const lowerPreferred = preferredLangs.map((l) => l.toLowerCase());
    for (const lang of lowerPreferred) {
        const match = blocks.find((b) => b.lang === lang);
        if (match) {
            return match.body;
        }
    }

    // Fall back to the last fenced block (models often show snippets then final answer)
    return blocks[blocks.length - 1].body;
}

export async function chatCompletion(opts: ChatCompletionOptions): Promise<ChatCompletionResult> {
    const url = `${opts.baseUrl.replace(/\/$/, "")}/chat/completions`;
    const headers: Record<string, string> = {
        "Content-Type": "application/json",
    };
    if (opts.apiKey) {
        headers.Authorization = `Bearer ${opts.apiKey}`;
    }

    const payload: Record<string, unknown> = {
        model: opts.model,
        messages: opts.messages,
        temperature: opts.temperature ?? 1.0,
        top_p: opts.topP ?? 0.95,
        top_k: opts.topK ?? 20,
        max_tokens: opts.maxTokens ?? 16384,
    };
    if (opts.tools) {
        payload.tools = opts.tools.map((tool) => ({ type: "function", function: tool }));
    }

    const start = performance.now();
    let status: number;
    let body: string;
    try {
        const res = await fetch(url, {
            method: "POST",
            headers,
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(opts.timeoutMs ?? 120_000),
        });
        status = res.status;
        body = await res.text();
    } catch (err) {
        // The connection failed or broke off. A model that takes too long is another error.
        throw err instanceof TypeError ? new ModelAwayError(`POST ${url} failed: ${reasonOf(err)}`) : err;
    }
    const latencyMs = Math.round(performance.now() - start);

    if (status !== 200) {
        const message = `POST ${url} failed: ${status} ${body}`;
        throw AWAY.includes(status) ? new ModelAwayError(message) : new Error(message);
    }

    const json = JSON.parse(body) as {
        model?: string;
        choices?: Array<{
            finish_reason?: string | null;
            message?: {
                content?: string | null;
                reasoning_content?: string | null;
                tool_calls?: ToolCall[] | null;
            };
        }>;
        usage?: {
            prompt_tokens?: number;
            completion_tokens?: number;
            total_tokens?: number;
        };
    };

    const choice = json.choices?.[0];
    const rawContent = choice?.message?.content ?? "";
    const split = splitReasoning(rawContent);
    const reasoning = choice?.message?.reasoning_content?.trim() || split.reasoning;

    const completionTokens = json.usage?.completion_tokens ?? null;
    const tokensPerSec =
        completionTokens !== null && latencyMs > 0
            ? Number(((completionTokens / latencyMs) * 1000).toFixed(1))
            : null;

    return {
        model: json.model ?? opts.model,
        rawContent,
        content: split.content,
        reasoning,
        toolCalls: choice?.message?.tool_calls ?? [],
        latencyMs,
        promptTokens: json.usage?.prompt_tokens ?? null,
        completionTokens,
        totalTokens: json.usage?.total_tokens ?? null,
        tokensPerSec,
        finishReason: choice?.finish_reason ?? null,
    };
}

/** `fetch` only says that it failed, and keeps the reason in the cause. */
function reasonOf({ message, cause }: Error): string {
    return cause instanceof Error && cause.message ? cause.message : message;
}
