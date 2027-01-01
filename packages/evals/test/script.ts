import type { Model, ToolCall } from "../dist/index.js";

/** What a scripted agent does next: it says something, or calls a tool. */
export type Step = string | { tool: string; input: object };

/** Plays the agent's part from a script. A step can use the answer to the last call. */
export function scripted(script: Array<Step | ((last: string) => Step)>): Model {
    let turn = 0;
    return async (messages) => {
        const next = script[turn++];
        const step = typeof next === "function" ? next(messages.at(-1)!.content) : next;
        const toolCalls: ToolCall[] =
            typeof step === "string"
                ? []
                : [{ id: `call_${turn}`, type: "function", function: { name: step.tool, arguments: JSON.stringify(step.input) } }];
        return { content: typeof step === "string" ? step : "", toolCalls, completionTokens: 0, promptTokens: 0 };
    };
}

export const collect = (last: string): Step => ({
    tool: "wyco_collect",
    input: { request_id: JSON.parse(last).request_id },
});
