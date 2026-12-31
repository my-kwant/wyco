import { useState } from "react";
import { endFreeSwitching, startFreeSwitching, type FreeSwitching as Status } from "../api.js";
import { freeSwitchingLine } from "../describe.js";
import { useDecision } from "./useDecision.js";

const ALLOW_FOR: ReadonlyArray<readonly [string, number | null]> = [
    ["15 minutes", 15],
    ["1 hour", 60],
    ["Until wyco stops", null],
];

/** Lets agents start and stop approved apps without asking for a while, and shows whether they may. */
export function FreeSwitching({ status, onChanged }: { status: Status | null; onChanged: () => void }) {
    const [isChoosing, setIsChoosing] = useState(false);
    const { isBusy, error, decide } = useDecision(onChanged);

    const allow = (minutes: number | null) => {
        setIsChoosing(false);
        void decide(() => startFreeSwitching(minutes));
    };

    if (status) {
        return (
            <section className="free-switching" aria-label="Agents">
                <p>Agents can start and stop your apps</p>
                <div className="device-head">
                    <p className="faint">{freeSwitchingLine(status)}</p>
                    <button type="button" className="link" disabled={isBusy} onClick={() => void decide(endFreeSwitching)}>
                        Ask me again
                    </button>
                </div>
                {error && <p className="bad" role="alert">{error}</p>}
            </section>
        );
    }

    // The choices open above the button, so that a double-click on it can't hit one of them
    return (
        <section className="free-switching" aria-label="Agents">
            {isChoosing && (
                <div className="device-actions" role="group" aria-label="Let agents start apps">
                    <p className="faint">
                        Agents can then start and stop the apps you've approved, without asking. All else still asks.
                    </p>
                    {ALLOW_FOR.map(([label, minutes]) => (
                        <button type="button" key={label} className="chip" disabled={isBusy} onClick={() => allow(minutes)}>
                            {label}
                        </button>
                    ))}
                </div>
            )}
            <button
                type="button"
                className="link"
                aria-expanded={isChoosing}
                disabled={isBusy}
                onClick={() => setIsChoosing(!isChoosing)}
            >
                {isChoosing ? "Cancel" : "Let agents start apps"}
            </button>
            {error && <p className="bad" role="alert">{error}</p>}
        </section>
    );
}
