import { useEffect, useState } from "react";
import { Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import type { ObservedValueOf } from "rxjs";
import { telemetry } from "@wyco/host";
import { memoryAlerts } from "@wyco/units";

type Reading = ObservedValueOf<ReturnType<typeof telemetry>>;

const SECONDS_BETWEEN = 2;
/** Two minutes. */
const KEPT = 60;

export default function Computer() {
    const [readings, setReadings] = useState<Reading[]>([]);
    const [alert, setAlert] = useState("");
    const [error, setError] = useState("");

    useEffect(() => {
        const failed = (err: Error) => setError(err.message);
        const subs = [
            telemetry({ pollIntervalMs: SECONDS_BETWEEN * 1000 }).subscribe({
                next: (reading) => setReadings((all) => [...all, reading].slice(-KEPT)),
                error: failed,
            }),
            memoryAlerts().subscribe({ next: ({ message }) => setAlert(message), error: failed }),
        ];
        return () => subs.forEach((sub) => sub.unsubscribe());
    }, []);

    const now = readings.at(-1);
    const points = readings.map(({ cpu, memory }, i) => ({
        ago: (readings.length - 1 - i) * SECONDS_BETWEEN,
        Processor: cpu.loadPercent,
        Memory: memory.usedPercent,
    }));

    return (
        <main>
            <div className="grid">
                <div>
                    <div className="big text-series-1">{now ? `${Math.round(now.cpu.loadPercent)}%` : "–"}</div>
                    <div>Processor</div>
                    <div className="muted">{now && `${now.cpu.threads} threads, ${now.cpu.clockGHz} GHz`}</div>
                </div>
                <div>
                    <div className="big text-series-2">{now ? `${Math.round(now.memory.usedPercent)}%` : "–"}</div>
                    <div>Memory</div>
                    <div className="muted">{now && `${now.memory.usedGiB} of ${now.memory.totalGiB} GiB`}</div>
                </div>
            </div>
            <div className="mt-4">
                <ResponsiveContainer width="100%" height={180}>
                    <LineChart data={points}>
                        <XAxis dataKey="ago" minTickGap={60} tickFormatter={(ago) => (ago ? `${ago} s ago` : "Now")} />
                        <YAxis domain={[0, 100]} ticks={[0, 50, 100]} unit="%" width={44} />
                        <Tooltip labelFormatter={(ago) => (ago ? `${ago} seconds ago` : "Now")} />
                        <Line dataKey="Processor" unit="%" stroke="var(--series-1)" strokeWidth={2} dot={false} isAnimationActive={false} />
                        <Line dataKey="Memory" unit="%" stroke="var(--series-2)" strokeWidth={2} dot={false} isAnimationActive={false} />
                    </LineChart>
                </ResponsiveContainer>
            </div>
            {alert && <p className="warn mt-3">{alert}</p>}
            {error && <p className="bad mt-3">{error}</p>}
        </main>
    );
}
