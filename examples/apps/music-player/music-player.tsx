import { useEffect, useRef, useState } from "react";
import { firstValueFrom, type ObservedValueOf } from "rxjs";
import { song, songs } from "@wyco/music";

type Song = ObservedValueOf<ReturnType<typeof songs>>[number];

/**
 * Plays one song at a time. An <audio> element can't load anything in a view, so the song is decoded
 * here. What was decoded can only be started once, so going on after a pause starts it anew.
 */
class Player {
    readonly context = new AudioContext();
    readonly meter = new AnalyserNode(this.context, { fftSize: 4096 });
    private readonly volume = new GainNode(this.context);
    private loaded: AudioBuffer | null = null;
    private source: AudioBufferSourceNode | null = null;
    /** Where the song is while it's paused, and otherwise where it was started. */
    private from = 0;
    private startedAt = 0;

    constructor(private readonly onEnd: () => void) {
        this.meter.connect(this.volume).connect(this.context.destination);
    }

    get duration(): number {
        return this.loaded?.duration ?? 0;
    }

    get position(): number {
        const played = this.source ? this.context.currentTime - this.startedAt : 0;
        return Math.min(this.from + played, this.duration);
    }

    async load(base64: string): Promise<void> {
        const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
        const loaded = await this.context.decodeAudioData(bytes.buffer);
        this.pause();
        this.loaded = loaded;
        this.from = 0;
    }

    play(from = this.position): void {
        this.pause();
        this.from = from;
        this.startedAt = this.context.currentTime;
        this.source = new AudioBufferSourceNode(this.context, { buffer: this.loaded });
        this.source.onended = this.onEnd;
        this.source.connect(this.meter);
        this.source.start(0, from);
    }

    pause(): void {
        this.from = this.position;
        if (this.source) {
            this.source.onended = null;
            this.source.stop();
            this.source = null;
        }
    }

    setVolume(volume: number): void {
        this.volume.gain.value = volume;
    }
}

const clock = (seconds: number) =>
    `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;

export default function MusicPlayer() {
    const [list, setList] = useState<Song[] | null>(null);
    const [current, setCurrent] = useState<Song | null>(null);
    const [isPlaying, setIsPlaying] = useState(false);
    const [position, setPosition] = useState(0);
    const [volume, setVolume] = useState(0.8);
    const [error, setError] = useState("");
    const player = useRef<Player | null>(null);
    const wanted = useRef("");

    const start = async (next: Song) => {
        // A browser makes sound only after a press, so the player is made on the first one
        player.current ??= new Player(() => skip.current(1));
        player.current.pause();
        player.current.setVolume(volume);
        wanted.current = next.id;
        setCurrent(next);
        setIsPlaying(false);
        setPosition(0);
        setError("");
        try {
            const { base64 } = await firstValueFrom(song({ id: next.id }));
            await player.current.load(base64);
            // Another song may have been chosen in the meantime
            if (wanted.current === next.id) {
                player.current.play();
                setIsPlaying(true);
            }
        } catch (err) {
            setError(`Couldn't play "${next.title}": ${err instanceof Error ? err.message : err}`);
        }
    };

    const toggle = () => {
        if (!player.current?.duration) {
            void start(current ?? list![0]!);
        } else if (isPlaying) {
            player.current.pause();
            setIsPlaying(false);
        } else {
            player.current.play();
            setIsPlaying(true);
        }
    };

    /** By 1 to the next song and by -1 to the one before. The player calls the latest version, once a song ends. */
    const skip = useRef((_by: number) => {});
    skip.current = (by) => {
        const at = list!.findIndex(({ id }) => id === current?.id);
        void start(list!.at((at + by) % list!.length)!);
    };

    useEffect(() => {
        const sub = songs().subscribe({ next: setList, error: (err: Error) => setError(err.message) });
        return () => {
            sub.unsubscribe();
            void player.current?.context.close();
        };
    }, []);

    useEffect(() => {
        if (!isPlaying) {
            return;
        }
        const timer = setInterval(() => setPosition(player.current!.position), 250);
        return () => clearInterval(timer);
    }, [isPlaying]);

    const duration = player.current?.duration ?? 0;
    const isEmpty = !list?.length;

    return (
        <main>
            <Bars meter={player.current?.meter} isPlaying={isPlaying} />
            <h2 className="mt-3 mb-0">{current?.title ?? "Choose a song"}</h2>
            <div className="muted">{current ? (current.artist ?? "Unknown artist") : `${list?.length ?? 0} songs`}</div>

            <div className="flex items-center gap-3 my-3">
                <span className="muted">{clock(position)}</span>
                <input
                    type="range"
                    className="flex-1 min-w-0"
                    aria-label="Position"
                    max={duration || 1}
                    step="any"
                    value={position}
                    disabled={!isPlaying}
                    onChange={(e) => {
                        player.current!.play(Number(e.target.value));
                        setPosition(Number(e.target.value));
                    }}
                />
                <span className="muted">{clock(duration)}</span>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex gap-2">
                    <button className="quiet" aria-label="Previous" disabled={isEmpty} onClick={() => skip.current(-1)}>◀◀</button>
                    <button disabled={isEmpty} onClick={toggle}>{isPlaying ? "Pause" : "Play"}</button>
                    <button className="quiet" aria-label="Next" disabled={isEmpty} onClick={() => skip.current(1)}>▶▶</button>
                </div>
                <label>
                    Volume
                    <input
                        type="range"
                        className="w-24"
                        max={1}
                        step={0.05}
                        value={volume}
                        onChange={(e) => {
                            player.current?.setVolume(Number(e.target.value));
                            setVolume(Number(e.target.value));
                        }}
                    />
                </label>
            </div>
            {error && <p className="bad mt-3">{error}</p>}

            <table className="mt-4">
                <tbody>
                    {list?.map((entry) => (
                        <tr key={entry.id}>
                            <td>
                                <button
                                    className={`quiet w-full text-left ${entry.id === current?.id ? "text-accent" : ""}`}
                                    onClick={() => void start(entry)}
                                >
                                    {entry.title}
                                </button>
                            </td>
                            <td className="muted align-middle">{entry.artist}</td>
                        </tr>
                    ))}
                </tbody>
            </table>
            {list && isEmpty && <p className="muted">There are no songs in the folder.</p>}
        </main>
    );
}

const BARS = 40;
/** The lowest and the highest tone shown, in Hz. */
const LOWEST = 50;
const HIGHEST = 10_000;

/** What is playing, from low tones on the left to high ones on the right. */
function Bars({ meter, isPlaying }: { meter: AnalyserNode | undefined; isPlaying: boolean }) {
    const canvas = useRef<HTMLCanvasElement>(null);

    useEffect(() => {
        const { width, height } = canvas.current!;
        const pen = canvas.current!.getContext("2d")!;
        const levels = new Uint8Array(meter?.frequencyBinCount ?? 1);
        const step = (meter?.context.sampleRate ?? 1) / 2 / levels.length;
        /** Each bar covers the same part of an octave, as we hear it. */
        const startOf = (bar: number) => Math.round((LOWEST * (HIGHEST / LOWEST) ** (bar / BARS)) / step);
        let frame = 0;
        const draw = () => {
            if (isPlaying) {
                meter!.getByteFrequencyData(levels);
                frame = requestAnimationFrame(draw);
            }
            pen.fillStyle = getComputedStyle(canvas.current!).color;
            pen.clearRect(0, 0, width, height);
            for (let bar = 0; bar < BARS; bar++) {
                const from = startOf(bar);
                const level = Math.max(0, ...levels.subarray(from, Math.max(from + 1, startOf(bar + 1))));
                const tall = Math.max(4, (level / 255) * height);
                pen.fillRect((bar * width) / BARS, height - tall, width / BARS - 4, tall);
            }
        };
        draw();
        return () => cancelAnimationFrame(frame);
    }, [meter, isPlaying]);

    return <canvas ref={canvas} width={800} height={160} className="w-full h-20 text-accent" aria-hidden />;
}
