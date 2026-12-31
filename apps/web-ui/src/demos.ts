import type { UnitManifest } from "@wyco/core";

const NAS_VIEW_MANIFEST: UnitManifest = {
    purpose: "See how full and how warm the NAS is, and restart its services",
    runs: "screen",
    uses: {
        "nas.shares.list": { tier: "metadata_only" },
        "nas.metrics.watch": { tier: "full" },
        "nas.files.read": { tier: "full" },
        "nas.fan.setTargetTemp": { tier: "full" },
        "nas.service.restart": { tier: "full", confirm: "per_invocation", max_calls_per_minute: 2 },
        "nas-alerts": { tier: "full" },
    },
};

const NAS_ALERTS_MANIFEST: UnitManifest = {
    purpose: "Tell you when the NAS runs hot or a share is nearly full",
    runs: "background",
    uses: {
        "nas.shares.list": { tier: "metadata_only" },
        "nas.metrics.watch": { tier: "full" },
        "core.notify": { tier: "full" },
    },
    output: {
        shape: "stream",
        schema: {
            type: "object",
            properties: {
                kind: { type: "string", enum: ["temp", "capacity"] },
                message: { type: "string" },
            },
            required: ["kind", "message"],
            additionalProperties: false,
        },
    },
};

const NAS_ALERTS = `
import { filter, map, merge, switchMap, tap, throttleTime, timer } from "rxjs";
import { metricsWatch, sharesList } from "@wyco/nas";
import { notify } from "@wyco/core";

const tempAlerts$ = metricsWatch({ intervalMs: 2500 }).pipe(
    filter((m) => m.tempC > 75),
    throttleTime(15_000),
    map((m) => ({ kind: "temp" as const, message: \`The NAS is running hot at \${m.tempC}°C\` })),
);

const shareAlerts$ = timer(0, 60_000).pipe(
    switchMap(() => sharesList({})),
    filter((list) => list.some((s) => s.usedPct >= 90)),
    map((list) => {
        const hot = list.filter((s) => s.usedPct >= 90).map((s) => \`\${s.name} (\${s.usedPct}%)\`);
        return { kind: "capacity" as const, message: \`Nearly full: \${hot.join(", ")}\` };
    }),
);

export default () => merge(tempAlerts$, shareAlerts$).pipe(
    tap((a) => notify({ level: "alert", message: a.message })),
);
`.trim();

const NAS_VIEW = `
import { useEffect, useState } from "react";
import { fanSetTargetTemp, filesRead, metricsWatch, serviceRestart, sharesList } from "@wyco/nas";
import { nasAlerts } from "@wyco/units";

const reason = (err: unknown) => (err instanceof Error ? err.message : String(err));

export default function HomeNas() {
    const [metrics, setMetrics] = useState<{ cpuPct: number; tempC: number } | null>(null);
    const [shares, setShares] = useState<Array<{ name: string; usedPct: number }>>([]);
    const [alert, setAlert] = useState<string | null>(null);
    const [log, setLog] = useState<string | null>(null);
    const [target, setTarget] = useState(55);
    const [status, setStatus] = useState("");

    useEffect(() => {
        const subs = [
            metricsWatch({ intervalMs: 2000 }).subscribe(setMetrics),
            sharesList({}).subscribe(setShares),
            nasAlerts().subscribe((a) => setAlert(a.message)),
        ];
        return () => subs.forEach((s) => s.unsubscribe());
    }, []);

    const applyTarget = async () => {
        try {
            const res = await fanSetTargetTemp({ targetTempC: Math.min(80, Math.max(30, target)) });
            setStatus(\`Fan target is now \${res.appliedTempC}°C\`);
        } catch (err) {
            setStatus(reason(err));
        }
    };

    const restart = async () => {
        setStatus("Waiting for your answer above");
        try {
            const res = await serviceRestart({ name: "smb" });
            setStatus(\`\${res.service} restarted\`);
        } catch (err) {
            setStatus(reason(err));
        }
    };

    return (
        <main>
            <div className="grid">
                <div>
                    <div className={metrics && metrics.tempC > 75 ? "big bad" : "big"}>
                        {metrics ? \`\${metrics.tempC}°C\` : "–"}
                    </div>
                    <div className="muted">Temperature</div>
                </div>
                <div>
                    <div className="big">{metrics ? \`\${metrics.cpuPct}%\` : "–"}</div>
                    <div className="muted">Processor</div>
                </div>
            </div>

            <h2>Shares</h2>
            <table>
                <tbody>
                    {shares.map((s) => (
                        <tr key={s.name}>
                            <td>{s.name}</td>
                            <td style={{ width: "55%" }}>
                                <progress max={100} value={s.usedPct} aria-label={s.name} />
                            </td>
                            <td className={s.usedPct >= 90 ? "bad" : ""}>{s.usedPct}%</td>
                        </tr>
                    ))}
                </tbody>
            </table>
            {alert && <p className="muted">Latest alert: {alert}</p>}

            <h2>Controls</h2>
            <div className="row">
                <label>
                    Fan target
                    <input type="number" min={30} max={80} value={target} onChange={(e) => setTarget(Number(e.target.value))} />
                </label>
                <button onClick={applyTarget}>Set</button>
                <button
                    className="quiet"
                    onClick={() => filesRead({ path: "/mnt/pool0/backups/status.log" }).subscribe({
                        next: (f) => setLog(f.content),
                        error: (err) => setStatus(reason(err)),
                    })}
                >
                    Read backup log
                </button>
                <button className="danger" onClick={restart}>Restart file sharing</button>
            </div>
            {status && <p role="status">{status}</p>}
            {log && <pre>{log}</pre>}
        </main>
    );
}
`.trim();

const DESK_MANIFEST: UnitManifest = {
    purpose: "Show the weather for a city and how busy this computer is",
    runs: "screen",
    uses: {
        "weather.hourly": { tier: "full", max_calls_per_minute: 10 },
        "host.telemetry": { tier: "full" },
    },
};

const DESK_VIEW = `
import { useEffect, useState } from "react";
import { telemetry } from "@wyco/host";
import { hourly } from "@wyco/weather";

const CITIES = {
    Berlin: [52.52, 13.41],
    London: [51.51, -0.13],
    "New York": [40.71, -74.01],
    Singapore: [1.35, 103.82],
    Sydney: [-33.87, 151.21],
} as const;
type City = keyof typeof CITIES;
type Hour = { time: string; temperatureC: number | null; rainChancePercent: number | null };
type Load = { cpu: { loadPercent: number }; memory: { usedPercent: number; usedGiB: number; totalGiB: number } };

export default function Desk() {
    const [city, setCity] = useState<City>("Berlin");
    const [hours, setHours] = useState<Hour[]>([]);
    const [error, setError] = useState("");
    const [load, setLoad] = useState<Load | null>(null);

    useEffect(() => {
        const [latitude, longitude] = CITIES[city];
        setHours([]);
        setError("");
        const sub = hourly({ latitude, longitude, hours: 12 }).subscribe({
            next: (r) => setHours(r.hours),
            error: () => setError("The forecast isn't available right now."),
        });
        return () => sub.unsubscribe();
    }, [city]);

    useEffect(() => {
        const sub = telemetry({ pollIntervalMs: 2000 }).subscribe(setLoad);
        return () => sub.unsubscribe();
    }, []);

    const temps = hours.map((h) => h.temperatureC ?? 0);
    const low = Math.min(...temps);
    const span = Math.max(1, Math.max(...temps) - low);

    return (
        <main>
            <div className="row" style={{ justifyContent: "space-between", alignItems: "start" }}>
                <div>
                    <div className="big">{hours[0] ? \`\${hours[0].temperatureC}°C\` : "–"}</div>
                    <div className="muted">{hours[0] || error ? \`Now in \${city}\` : \`Loading the forecast for \${city}…\`}</div>
                </div>
                <select aria-label="City" value={city} onChange={(e) => setCity(e.target.value as City)}>
                    {Object.keys(CITIES).map((c) => <option key={c}>{c}</option>)}
                </select>
            </div>
            {error && <p className="bad">{error}</p>}
            <div style={{ display: "grid", gridTemplateColumns: "repeat(12, minmax(0, 1fr))", gap: 4, height: 132, margin: "18px 0" }}>
                {hours.map((h) => (
                    <div key={h.time} style={{ display: "flex", flexDirection: "column", justifyContent: "end", textAlign: "center", fontSize: 12 }}>
                        <span>{Math.round(h.temperatureC ?? 0)}°</span>
                        <div style={{ height: 12 + (60 * ((h.temperatureC ?? 0) - low)) / span, background: "var(--accent)", borderRadius: 4, margin: "4px 0" }} />
                        <span className="muted">{h.time.slice(11, 13)}</span>
                    </div>
                ))}
            </div>
            <h2>This computer</h2>
            <table>
                <tbody>
                    <tr>
                        <td>Processor</td>
                        <td style={{ width: "50%" }}><progress max={100} value={load?.cpu.loadPercent ?? 0} aria-label="Processor" /></td>
                        <td>{load ? \`\${load.cpu.loadPercent}%\` : "–"}</td>
                    </tr>
                    <tr>
                        <td>Memory</td>
                        <td><progress max={100} value={load?.memory.usedPercent ?? 0} aria-label="Memory" /></td>
                        <td>{load ? \`\${load.memory.usedGiB} of \${load.memory.totalGiB} GiB\` : "–"}</td>
                    </tr>
                </tbody>
            </table>
        </main>
    );
}
`.trim();

/** Units that belong together, by ID. The last one uses the others. */
export type Demo = Record<string, { manifest: UnitManifest; source: string }>;

export function mainUnitOf(demo: Demo): string {
    return Object.keys(demo).at(-1)!;
}

/** Offered only when the sources they need are running. */
export const DEMOS: Demo[] = [
    { desk: { manifest: DESK_MANIFEST, source: DESK_VIEW } },
    {
        "nas-alerts": { manifest: NAS_ALERTS_MANIFEST, source: NAS_ALERTS },
        "home-nas": { manifest: NAS_VIEW_MANIFEST, source: NAS_VIEW },
    },
];
