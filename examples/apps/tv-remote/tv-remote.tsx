import { useEffect, useState, type ReactNode } from "react";
import type { ObservedValueOf } from "rxjs";
import { apps, keypress, launch, nowPlaying, power } from "@wyco/roku";

type Playing = ObservedValueOf<ReturnType<typeof nowPlaying>>;
type App = ObservedValueOf<ReturnType<typeof apps>>[number];
type Key = Parameters<typeof keypress>[0]["key"];

const STATES: Record<string, string> = { play: "Playing", pause: "Paused", buffer: "Loading" };

/** Such as "1:55:16" or "4:05". */
function clock(seconds: number): string {
    const twoDigits = (n: number) => String(Math.floor(n) % 60).padStart(2, "0");
    const hours = Math.floor(seconds / 3600);
    const minutes = hours ? `${hours}:${twoDigits(seconds / 60)}` : Math.floor(seconds / 60);
    return `${minutes}:${twoDigits(seconds)}`;
}

export default function TvRemote() {
    const [playing, setPlaying] = useState<Playing | null>(null);
    const [installed, setInstalled] = useState<App[]>([]);
    const [error, setError] = useState("");

    const failed = (err: Error) => setError(err.message);
    useEffect(() => {
        const subs = [
            nowPlaying({ pollIntervalMs: 2000 }).subscribe({ next: setPlaying, error: failed }),
            apps().subscribe({ next: setInstalled, error: failed }),
        ];
        return () => subs.forEach((sub) => sub.unsubscribe());
    }, []);

    const send = (call: Promise<unknown>) => {
        setError("");
        call.catch(failed);
    };
    const button = (key: Key, label: string, face: ReactNode, look = "quiet") => (
        <button className={`${look} px-0`} aria-label={label} title={label} onClick={() => send(keypress({ key }))}>
            {face}
        </button>
    );

    const player = playing?.player;
    const state = player && STATES[player.state];
    const { positionSeconds: position, durationSeconds: duration } = player ?? {};

    return (
        <main>
            <div className="flex justify-between items-start gap-3">
                <div>
                    <h2 className="m-0">{playing ? playing.app.name : "Looking for the TV…"}</h2>
                    <div className="muted">
                        {state ?? "Nothing is playing"}
                        {state && position != null && duration ? `, ${clock(position)} of ${clock(duration)}` : ""}
                    </div>
                </div>
                <div className="flex gap-2">
                    <button className="quiet" onClick={() => send(power({ on: true }))}>On</button>
                    <button className="quiet" onClick={() => send(power({ on: false }))}>Off</button>
                </div>
            </div>
            {error && <p className="bad mt-3">{error}</p>}

            <div className="flex flex-wrap justify-center gap-6 my-5">
                <div className="grid grid-cols-[repeat(3,68px)] auto-rows-[48px] gap-2">
                    {button("back", "Back", "Back")}
                    {button("up", "Up", "▲")}
                    {button("home", "Home", "Home")}
                    {button("left", "Left", "◀")}
                    {button("select", "OK", "OK", "")}
                    {button("right", "Right", "▶")}
                    {button("info", "Options", "✱")}
                    {button("down", "Down", "▼")}
                    {button("replay", "Replay", "Replay")}
                </div>
                <div className="grid grid-cols-[repeat(3,68px)] auto-rows-[48px] gap-2">
                    {button("rewind", "Rewind", "◀◀")}
                    {button("play", "Play or pause", player?.state === "play" ? "Pause" : "Play")}
                    {button("forward", "Fast forward", "▶▶")}
                    {button("volume_down", "Quieter", "−")}
                    {button("mute", "Mute", "Mute")}
                    {button("volume_up", "Louder", "+")}
                </div>
            </div>

            <div className="row">
                {installed.slice(0, 8).map(({ id, name }) => (
                    <button key={id} className="quiet" onClick={() => send(launch({ appId: id }))}>
                        {name}
                    </button>
                ))}
            </div>
        </main>
    );
}
