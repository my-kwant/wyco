import type { Browser, RenderChecker } from "@wyco/daemon";
import { startChat, type Conversation, type Model } from "../episode/agent.js";
import { User, type Question } from "../episode/user.js";
import { startWyco } from "../episode/wyco.js";
import { Home } from "./home.js";
import type { LightTask } from "./tasks.js";
import { Tryout, type Check } from "./tryout.js";

export interface LightResult extends Conversation {
    task: string;
    /** The agent ended with nothing that the user could try. */
    isMissing: boolean;
    /** What the user expected, as far as they got. */
    checks: Check[];
    questions: Question[];
    /** How often a plan or code was wrong. */
    refused: number;
    /** What the agent left as a draft in the end, so that the user doesn't have it. */
    unsubmitted: string[];
    /** What the agent wrote, by unit. */
    code: Record<string, string>;
    ms: number;
}

export interface LightOptions {
    model: Model;
    browser: Browser;
    renderChecker: RenderChecker;
}

/**
 * Agents stop once wyco waits for the user, and can't know when that is over. So the user says it, in words
 * that also answer an agent that only asked whether it should begin.
 */
const GO_ON = "Yes, I've allowed everything. Please go on.";
/** Says where the reason is, and not what it is. An agent has to ask wyco for that. */
const DECLINED = "I've declined that, and told wyco what I don't want. Please go on without it.";
/** Planning, submitting and switching on can each end with a question. */
const MAX_REPLIES = 2;

/** From the request to what the user notices when they try the result. */
export async function runLightEpisode(task: LightTask, { model, browser, renderChecker }: LightOptions): Promise<LightResult> {
    const start = performance.now();
    let home!: Home;
    const wyco = startWyco((gate) => {
        home = new Home(gate);
    }, renderChecker);
    const { gate, supervisor, server } = wyco;
    const user = new User(gate, task.habits);
    const tryout = new Tryout(home, wyco, user, browser);

    try {
        await task.prepare?.(home);
        const existing = new Set(gate.listUnits().map(({ id }) => id));
        const made = () => gate.listUnits().filter(({ id, active }) => active && !existing.has(id));
        const isDone = () =>
            task.makes === "view"
                ? made().some(({ active }) => active!.manifest.runs === "screen")
                : made().some(({ id }) => supervisor.isRunning(id));

        const { conversation, send } = await startChat(model, server, () => user.decide());
        await send(task.request);
        for (let replies = 0; replies < MAX_REPLIES && !isDone(); replies++) {
            await send(user.questions.at(-1)?.answer === "no" ? DECLINED : GO_ON);
        }

        const code = Object.fromEntries(made().map(({ id, active }) => [id, active!.code.source]));
        const isMissing = !isDone();
        if (!isMissing) {
            await task.tryOut(tryout);
        }
        return {
            task: task.id,
            isMissing,
            checks: tryout.checks,
            questions: user.questions,
            refused: countRefused(conversation.messages),
            unsubmitted: gate.listUnits().flatMap(({ id, draft }) => (draft ? [id] : [])),
            code,
            ms: Math.round(performance.now() - start),
            ...conversation,
        };
    } finally {
        await tryout.end();
        await supervisor.shutdown();
    }
}

/** Answers to plans and code that only say what is wrong with them. */
function countRefused(messages: Conversation["messages"]): number {
    const names = new Map<string, string>();
    let refused = 0;
    for (const message of messages) {
        if (message.role === "assistant") {
            message.tool_calls?.forEach(({ id, function: { name } }) => names.set(id, name));
        } else if (message.role === "tool") {
            const name = names.get(message.tool_call_id);
            const { guide, ok } = JSON.parse(message.content) as { guide?: unknown; ok?: boolean };
            const isPlan = name === "wyco_plan_units" && !guide;
            const isCode = (name === "wyco_try_unit" || name === "wyco_submit_units") && !ok;
            refused += isPlan || isCode ? 1 : 0;
        }
    }
    return refused;
}
