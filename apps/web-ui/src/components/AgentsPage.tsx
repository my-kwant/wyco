import type { CapabilityDescriptor } from "@wyco/core";
import {
    actionTitle,
    choiceOf,
    commonChoices,
    groupsOf,
    whyAsk,
    type AgentActionGroup,
} from "../agentActions.js";
import { chooseForAgents, type AgentAction, type AgentChoice } from "../api.js";
import { choiceTitle } from "../describe.js";
import { useDecision } from "./useDecision.js";

type Choose = (ids: string[], choice: AgentChoice) => void;

function ChoiceList({
    label,
    choices,
    current,
    until = null,
    isBusy,
    onChoose,
}: {
    label: string;
    choices: readonly AgentChoice[];
    /** Null if it differs between those that the list is about. */
    current: AgentChoice | null;
    until?: number | null;
    isBusy: boolean;
    onChoose: (choice: AgentChoice) => void;
}) {
    return (
        <select
            className="choice"
            aria-label={label}
            value={current ?? ""}
            disabled={isBusy}
            onChange={(event) => onChoose(event.target.value as AgentChoice)}
        >
            {current === null && (
                <option value="" disabled>
                    Different
                </option>
            )}
            {choices.map((choice) => (
                <option key={choice} value={choice}>
                    {choiceTitle(choice, until)}
                </option>
            ))}
        </select>
    );
}

function ActionRow({
    action,
    title,
    isBusy,
    choose,
}: {
    action: AgentAction;
    title: string;
    isBusy: boolean;
    choose: Choose;
}) {
    const { id, source, until, choices } = action;
    return (
        <li className="agent-action">
            <div>
                <p>{title}</p>
                <p className="faint">
                    {whyAsk(action)}.{source !== "units" && <code> {id}</code>}
                </p>
            </div>
            {choices.length > 0 && (
                <ChoiceList
                    label={title}
                    choices={choices}
                    current={choiceOf(action)}
                    until={until}
                    isBusy={isBusy}
                    onChoose={(choice) => choose([id], choice)}
                />
            )}
        </li>
    );
}

function ActionGroup({
    group: { source, title, actions },
    catalogue,
    isBusy,
    choose,
}: {
    group: AgentActionGroup;
    catalogue: ReadonlyMap<string, CapabilityDescriptor>;
    isBusy: boolean;
    choose: Choose;
}) {
    const { choices, current } = commonChoices(actions);
    const open = actions.filter((action) => action.choices.length > 0);
    return (
        <section>
            <div className="agent-action">
                <h2>{title}</h2>
                {open.length > 1 && (
                    <label className="faint">
                        All of them{" "}
                        <ChoiceList
                            label={`All of ${title}`}
                            choices={choices}
                            current={current !== null && choices.includes(current) ? current : null}
                            isBusy={isBusy}
                            onChoose={(choice) => choose(open.map(({ id }) => id), choice)}
                        />
                    </label>
                )}
            </div>
            <ul>
                {actions.map((action) => (
                    <ActionRow
                        key={action.id}
                        action={action}
                        title={actionTitle(action.id, source, catalogue)}
                        isBusy={isBusy}
                        choose={choose}
                    />
                ))}
            </ul>
        </section>
    );
}

/** What agents may do without asking, and where the user changes that. */
export function AgentsPage({
    actions,
    catalogue,
    onChanged,
}: {
    actions: readonly AgentAction[];
    catalogue: ReadonlyMap<string, CapabilityDescriptor>;
    onChanged: () => void;
}) {
    const { isBusy, error, decide } = useDecision(onChanged);
    const choose: Choose = (ids, choice) => void decide(() => chooseForAgents(ids, choice));
    return (
        <div className="page">
            <h1>Agents</h1>
            <p>
                What agents may do without asking you. It counts for every agent that is connected. Your apps aren't
                affected, and no agent gets private data without you.
            </p>
            {error && (
                <p className="bad" role="alert">
                    {error}
                </p>
            )}
            {actions.length === 0 && <p className="faint">There is nothing that agents could do yet.</p>}
            {groupsOf(actions).map((group) => (
                <ActionGroup key={group.source} group={group} catalogue={catalogue} isBusy={isBusy} choose={choose} />
            ))}
        </div>
    );
}
