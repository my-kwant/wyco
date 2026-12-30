/** A view of about 100 lines, and changes to it that a user could ask for. */
import { typecheckComponent } from "../typecheck.js";

export const DECLARATIONS = `
declare module "@wyco/lighting" {
    import type { Observable } from "rxjs";
    export type Scene = "aurora" | "sunset" | "fireplace" | "rainbow" | "reading" | "focus";
    /** @shape fire @effect mutating */
    export function scene(input: { name: Scene; brightness?: number }): Promise<void>;
    /** @shape fire @effect mutating */
    export function power(input: { on: boolean }): Promise<void>;
    /** @shape fire @effect mutating */
    export function brightness(input: { percent: number }): Promise<void>;
    /** @shape stream @effect none */
    export function state(input?: Record<string, never>): Observable<{ on: boolean; brightness: number; running: string | null }>;
}

declare module "@wyco/host" {
    import type { Observable } from "rxjs";
    /** @shape stream @effect none */
    export function telemetry(input?: Record<string, never>): Observable<{ cpuTempC: number; memoryPct: number }>;
}
`.trim();

export const CODE = `import { useEffect, useRef, useState } from "react";
import { brightness, power, scene, state, type Scene } from "@wyco/lighting";

interface Mode {
    title: string;
    hint: string;
    scene: Scene;
    percent: number;
}

const MODES: Mode[] = [
    { title: "Deep work", hint: "Bright and still", scene: "focus", percent: 90 },
    { title: "Movie", hint: "Low and warm", scene: "sunset", percent: 20 },
    { title: "Read", hint: "Warm, from one side", scene: "reading", percent: 60 },
];

function describe(error: unknown): string {
    const text = String(error);
    return text.includes("USER_DENIED") ? "You didn't allow it." : "The light didn't answer. Try again.";
}

export default function RoomModes() {
    const [isOn, setIsOn] = useState(false);
    const [level, setLevel] = useState(0);
    const [active, setActive] = useState<string | null>(null);
    const [isBusy, setIsBusy] = useState(false);
    const [problem, setProblem] = useState("");
    const slider = useRef<HTMLInputElement>(null);

    useEffect(() => {
        const light = state().subscribe({
            next: (now) => {
                setIsOn(now.on);
                setLevel(now.brightness);
                setProblem("");
            },
            error: (error) => setProblem(describe(error)),
        });
        return () => light.unsubscribe();
    }, []);

    const run = async (title: string | null, call: () => Promise<void>) => {
        setIsBusy(true);
        setProblem("");
        try {
            await call();
            setActive(title);
        } catch (error) {
            setProblem(describe(error));
        } finally {
            setIsBusy(false);
        }
    };

    return (
        <div className="p-3">
            <div className="flex justify-between items-center gap-2 mb-3">
                <div>
                    <h2 className="m-0">{active ?? (isOn ? "Light is on" : "Light is off")}</h2>
                    <p className="muted">{isOn ? \`\${level}% bright\` : "Choose a mode to start"}</p>
                </div>
                <button
                    className="quiet"
                    disabled={isBusy}
                    onClick={() => run(null, () => power({ on: !isOn }))}
                >
                    {isOn ? "Turn off" : "Turn on"}
                </button>
            </div>

            <div className="grid">
                {MODES.map((mode) => (
                    <button
                        key={mode.title}
                        className={active === mode.title ? "" : "quiet"}
                        disabled={isBusy}
                        onClick={() =>
                            run(mode.title, () => scene({ name: mode.scene, brightness: mode.percent }))
                        }
                    >
                        <strong>{mode.title}</strong>
                        <span className="muted">{mode.hint}</span>
                    </button>
                ))}
            </div>

            <label className="flex-col items-start mt-3">
                Brightness
                <input
                    ref={slider}
                    type="range"
                    min={1}
                    max={100}
                    value={level}
                    disabled={!isOn || isBusy}
                    onChange={(event) => setLevel(Number(event.target.value))}
                    onPointerUp={() => run(active, () => brightness({ percent: level }))}
                />
            </label>

            {problem && <p className="bad">{problem}</p>}
        </div>
    );
}
`;

export interface EditTask {
    id: string;
    request: string;
    /** What the changed code has to contain, and what it must not. */
    has: RegExp[];
    hasNot?: RegExp[];
}

export const EDIT_TASKS: readonly EditTask[] = [
    {
        id: "one-entry",
        request: 'Add a mode "Party" with the scene rainbow at 100 percent. Its hint is "Colors that move".',
        has: [/title: "Party"/, /scene: "rainbow"/, /Colors that move/],
    },
    {
        id: "two-places",
        request: 'Say "Brightness of the strip" at the slider instead of "Brightness", and "Switch off" and "Switch on" on the button.',
        has: [/Brightness of the strip/, /"Switch off" : "Switch on"/],
        hasNot: [/Turn off/, /Turn on"/],
    },
    {
        id: "remove",
        request: "Remove the brightness slider, and all of the code that only it needs.",
        has: [/state\(\)/],
        hasNot: [/type="range"/, /useRef/, /\bbrightness\(\{/],
    },
    {
        id: "new-reading",
        request:
            'Show the temperature of the processor at the bottom, such as "CPU 54 °C", from telemetry of @wyco/host, which the view may use now. Until the first value arrives, say "CPU –".',
        has: [/from "@wyco\/host"/, /telemetry\(/, /cpuTempC/, /°C/],
    },
    {
        id: "quoted-class",
        request:
            'Give the active mode a check mark "✓ " before its title, and aria-pressed on every mode button. If a call fails, also show which mode it was, such as: "Movie" didn\'t start.',
        has: [/✓/, /aria-pressed=\{/, /didn.{1,6}t start/],
    },
];

/** Empty if the code does what was asked for, as far as this can tell. */
export function mistakesIn(task: EditTask, code: string): string[] {
    const { ok, diagnostics } = typecheckComponent({
        filename: "view.tsx",
        code,
        envDts: DECLARATIONS,
        jsx: true,
        harnessCode: `import React from "react";\nimport View from "./view";\nvoid React.createElement(View);`,
    });
    return [
        ...(ok ? [] : diagnostics.slice(0, 2)),
        ...task.has.filter((wanted) => !wanted.test(code)).map((wanted) => `missing ${wanted}`),
        ...(task.hasNot ?? []).filter((old) => old.test(code)).map((old) => `still has ${old}`),
    ];
}
