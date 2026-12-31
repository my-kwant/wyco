import { unitTitle } from "@wyco/core/shell";
import { useState, type MouseEvent } from "react";
import {
    answerDevice,
    clearDevice,
    dropPriority,
    lockDevice,
    returnDevice,
    unlockDevice,
    type DeviceStatus,
    type Handover,
} from "../api.js";
import {
    capitalized,
    deviceLine,
    deviceQuestion,
    deviceStack,
    reveal,
    type DeviceQuestion,
} from "../describe.js";
import { Icon } from "./Icon.js";
import { Ask } from "./Questions.js";

const LOCK_FOR: ReadonlyArray<readonly [string, number | null]> = [
    ["1 hour", 60],
    ["3 hours", 180],
    ["Until I unlock it", null],
];

/** Sends what the user decided, and says so if that didn't work. */
function useDecision(onDecided: () => void) {
    const [isBusy, setIsBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const decide = async (send: () => Promise<void>) => {
        setIsBusy(true);
        setError(null);
        try {
            await send();
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
        setIsBusy(false);
        onDecided();
    };
    return { isBusy, error, decide };
}

/** Asks whether an app gets what another one is using. */
export function DeviceQuestionCard({ question, onDecided }: { question: DeviceQuestion; onDecided: () => void }) {
    const { isBusy, error, decide } = useDecision(onDecided);
    const { id, unit_id: unitId, device } = question;
    const { title, text } = deviceQuestion(question);
    const holder = device.stack[0]?.unit_id;
    const answer = (handover: Handover) => void decide(() => answerDevice(device.source, id, handover));

    return (
        <Ask title={title}>
            <p>{text}</p>
            {error && <p role="alert">{error}</p>}
            <div className="ask-actions">
                <button type="button" className="secondary" disabled={isBusy} onClick={() => answer("no")}>
                    Not now
                </button>
                <button type="button" className="secondary" disabled={isBusy} onClick={() => answer("one_hour")}>
                    For 1 hour
                </button>
                <button type="button" disabled={isBusy} onClick={() => answer("until_done")}>
                    Until it's done
                </button>
            </div>
            {holder && holder !== unitId && (
                <button type="button" className="link" disabled={isBusy} onClick={() => answer("always")}>
                    Always let {unitTitle(unitId)} interrupt {unitTitle(holder)}
                </button>
            )}
        </Ask>
    );
}

/** The apps that use a device, the one in control first. The user can drop some of them, or all. */
function DeviceStack({
    device,
    isBusy,
    decide,
}: { device: DeviceStatus } & Pick<ReturnType<typeof useDecision>, "isBusy" | "decide">) {
    const { source } = device;
    const apps = deviceStack(device);
    /** The list gets shorter at once, so the rest of a double-click would hit what has moved there. */
    const once = ({ detail: clicks }: MouseEvent, change: () => Promise<void>) => {
        if (clicks < 2) {
            void decide(change);
        }
    };
    return (
        <>
            <ol className="device-stack">
                {apps.map(({ id, name, turn }, i) => {
                    const dropped = apps.slice(0, i).map((app) => app.name);
                    return (
                        <li key={id}>
                            <button
                                type="button"
                                disabled={isBusy || i === 0}
                                title={i === 0 ? undefined : `Back to ${name}, without ${dropped.join(" and ")}`}
                                onClick={(event) => once(event, () => returnDevice(source, id))}
                            >
                                {name}
                                <span className="faint">{turn}</span>
                            </button>
                        </li>
                    );
                })}
            </ol>
            <div className="device-head">
                <p className="faint">{apps.length > 1 && "Choose an app to drop those above it."}</p>
                <button
                    type="button"
                    className="link"
                    title={`${reveal(device.name)} goes back to how it was before`}
                    disabled={isBusy}
                    onClick={(event) => once(event, () => clearDevice(source))}
                >
                    {apps.length > 1 ? "Clear all" : "Clear"}
                </button>
            </div>
        </>
    );
}

/** Who has a device such as the light and who is next, and what the user can change about that. */
export function DeviceRow({
    device,
    isOpen,
    onToggle,
    onChanged,
}: {
    device: DeviceStatus;
    /** Shows the whole list. */
    isOpen: boolean;
    onToggle: () => void;
    onChanged: () => void;
}) {
    const [isChoosing, setIsChoosing] = useState(false);
    const { isBusy, error, decide } = useDecision(onChanged);
    const { source, stack, locked, priorities } = device;
    const name = reveal(device.name);

    const lock = (minutes: number | null) => {
        setIsChoosing(false);
        void decide(() => lockDevice(source, minutes));
    };

    return (
        <section className="device" id={`device-${source}`} aria-label={device.name}>
            <div className="device-head">
                {stack.length > 0 ? (
                    <button
                        type="button"
                        className="device-line"
                        aria-expanded={isOpen}
                        onClick={onToggle}
                    >
                        {isOpen ? capitalized(name) : deviceLine(device)}
                        <Icon name="down" />
                    </button>
                ) : (
                    <p>{deviceLine(device)}</p>
                )}
                {locked ? (
                    <button
                        type="button"
                        className="icon-button"
                        data-on
                        aria-label={`Unlock ${name}`}
                        title={`Unlock ${name}`}
                        disabled={isBusy}
                        onClick={() => void decide(() => unlockDevice(source))}
                    >
                        <Icon name="locked" />
                    </button>
                ) : (
                    <button
                        type="button"
                        className="icon-button"
                        aria-label={`Lock ${name}`}
                        title={`Lock ${name}`}
                        aria-expanded={isChoosing}
                        onClick={() => setIsChoosing(!isChoosing)}
                    >
                        <Icon name="unlocked" />
                    </button>
                )}
            </div>
            {isOpen && stack.length > 0 && <DeviceStack device={device} isBusy={isBusy} decide={decide} />}
            {isChoosing && !locked && (
                <div className="device-actions" role="group" aria-label={`Lock ${name}`}>
                    <p className="faint">Lock it, so that no app changes it by itself:</p>
                    {LOCK_FOR.map(([label, minutes]) => (
                        <button type="button" key={label} className="chip" disabled={isBusy} onClick={() => lock(minutes)}>
                            {label}
                        </button>
                    ))}
                </div>
            )}
            {locked && <p className="faint">No app changes it by itself. You still can, with a press.</p>}
            {priorities.map((priority) => (
                <p key={`${priority.unit_id} ${priority.over}`} className="faint">
                    {unitTitle(priority.unit_id)} may always interrupt {unitTitle(priority.over)}.{" "}
                    <button
                        type="button"
                        className="link"
                        disabled={isBusy}
                        onClick={() => void decide(() => dropPriority(source, priority))}
                    >
                        Ask me again
                    </button>
                </p>
            ))}
            {error && <p className="bad" role="alert">{error}</p>}
        </section>
    );
}
