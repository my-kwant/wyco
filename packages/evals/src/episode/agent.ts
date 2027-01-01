import type { WycoMcpFrontend } from "@wyco/mcp-server";
import { EndedEarlyError, ModelAwayError, type ChatCompletionResult, type ChatMessage, type ToolSpec } from "../client.js";

/** Answers a conversation, with calls to these tools if it likes. */
export type Model = (
    messages: ChatMessage[],
    tools: ToolSpec[],
) => Promise<
    Pick<ChatCompletionResult, "content" | "toolCalls" | "completionTokens" | "promptTokens"> &
        Partial<Pick<ChatCompletionResult, "reasoning">>
>;

/** What was said so far. */
export interface Conversation {
    /** Everything the model was sent and wrote. */
    messages: ChatMessage[];
    replies: string[];
    /** What the model thought before each step, if it says so. Shows what it puzzles over. */
    thoughts: string[];
    steps: number;
    completionTokens: number;
    /** The longest prompt, which is also how much of the context was used. */
    promptTokens: number;
}

/** What a chat app says to its model before the instructions of any server. It says nothing of wyco. */
const CHAT_APP = "You are a helpful assistant in a chat app on the user's computer. The user has connected servers that give you tools.";

/** For each message of the user. */
const MAX_STEPS = 20;

export interface Chat {
    conversation: Conversation;
    /** Resolves once the agent has nothing more to do. */
    send: (text: string) => Promise<void>;
}

/**
 * Stands in for a chat app such as Claude Desktop: a model that knows of wyco only what its MCP server
 * says. `afterCall` lets the user answer what a call left waiting.
 */
export async function startChat(
    model: Model,
    server: WycoMcpFrontend,
    afterCall: () => Promise<void>,
): Promise<Chat> {
    const ask = async (method: string, params?: Record<string, unknown>) => {
        const reply = await server.handleRequest({ jsonrpc: "2.0", id: 1, method, params });
        const { result, error } = reply as { result?: any; error?: { message: string } };
        if (error) {
            throw new Error(error.message);
        }
        return result;
    };

    const { instructions } = await ask("initialize");
    const today = new Date().toLocaleDateString("en-US", { dateStyle: "full" });
    const messages: ChatMessage[] = [
        { role: "system", content: `${CHAT_APP} Today is ${today}.\n\n# Connected servers\n\n## wyco\n${instructions}` },
    ];
    const conversation: Conversation = { messages, replies: [], thoughts: [], steps: 0, completionTokens: 0, promptTokens: 0 };

    const names = new Map<string, string>();
    const { tools } = await ask("tools/list");
    const specs: ToolSpec[] = tools.map(({ name, description, inputSchema }: any) => {
        // Models take no dots in a tool's name, so chat apps replace them
        const plain = name.replaceAll(".", "_");
        names.set(plain, name);
        return { name: plain, description, parameters: inputSchema };
    });
    const call = async (name: string, args: string): Promise<string> => {
        try {
            const params = { name: names.get(name) ?? name, arguments: JSON.parse(args || "{}") };
            const { content } = await ask("tools/call", params);
            return content.flatMap((part: { text?: string }) => part.text ?? []).join("\n");
        } catch (err) {
            return JSON.stringify({ error: err instanceof Error ? err.message : String(err) });
        }
    };

    const answerTo = async (said: ChatMessage[]) => {
        try {
            return await model(said, specs);
        } catch (err) {
            throw err instanceof ModelAwayError ? err : new EndedEarlyError(err, said);
        }
    };
    const send = async (request: string) => {
        messages.push({ role: "user", content: request });
        for (let step = 0; step < MAX_STEPS; step++) {
            const { content, toolCalls, reasoning, completionTokens, promptTokens } = await answerTo(messages);
            conversation.steps++;
            conversation.thoughts.push(reasoning ?? "");
            conversation.completionTokens += completionTokens ?? 0;
            conversation.promptTokens = Math.max(conversation.promptTokens, promptTokens ?? 0);
            messages.push({ role: "assistant", content, ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}) });
            if (content) {
                conversation.replies.push(content);
            }
            if (toolCalls.length === 0) {
                return;
            }

            for (const { id, function: { name, arguments: args } } of toolCalls) {
                const result = await call(name, args);
                await afterCall();
                messages.push({ role: "tool", tool_call_id: id, content: result });
            }
        }
    };
    return { conversation, send };
}
