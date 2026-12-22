import type { ApplicationManifest } from "@wyco/core";

export const NAS_DEMO_MANIFEST: ApplicationManifest = {
    id: "app_nas_control_v1",
    name: "Home NAS Dashboard & Disk Watcher",
    version: "1.0.0",
    purpose: "Monitor share capacity, browse local files, and restart NAS services",
    capabilities: [
        { id: "nas.shares.list", tier: "metadata_only" },
        { id: "nas.metrics.watch", tier: "full" },
        { id: "nas.files.read", tier: "full" },
        { id: "nas.fan.setTargetTemp", tier: "full" },
        {
            id: "nas.service.restart",
            tier: "full",
            confirm: "per_invocation",
            max_calls_per_minute: 2,
        },
    ],
    components: {
        view: {
            entry: "view.tsx",
            runtime: "browser_iframe",
            allowed_capabilities: [
                "nas.shares.list",
                "nas.metrics.watch",
                "nas.files.read",
                "nas.fan.setTargetTemp",
                "nas.service.restart",
            ],
            allowed_streams: ["watcher"],
        },
        watcher: {
            entry: "watcher.ts",
            runtime: "deno_worker",
            allowed_capabilities: ["nas.shares.list", "nas.metrics.watch"],
            output_schema: {
                type: "object",
                properties: {
                    kind: { type: "string", enum: ["temp", "capacity"] },
                    message: { type: "string" },
                },
                required: ["kind", "message"],
                additionalProperties: false,
            },
        },
    },
};

export const NAS_DEMO_WATCHER_SOURCE = `
import { filter, map, merge, switchMap, tap, throttleTime, timer } from "rxjs";
import { metricsWatch, sharesList } from "@wyco/nas";
import { notify } from "@wyco/core";

const tempAlerts$ = metricsWatch({ intervalMs: 2500 }).pipe(
    filter((m) => m.tempC > 75),
    throttleTime(15_000),
    map((m) => ({ kind: "temp" as const, message: \`NAS temp critical: \${m.tempC}°C\` })),
);

const shareAlerts$ = timer(0, 60_000).pipe(
    switchMap(() => sharesList({})),
    filter((list) => list.some((s) => s.usedPct >= 90)),
    map((list) => {
        const hot = list.filter((s) => s.usedPct >= 90).map((s) => \`\${s.name} (\${s.usedPct}%)\`);
        return { kind: "capacity" as const, message: \`Shares >= 90%: \${hot.join(", ")}\` };
    }),
);

export default merge(tempAlerts$, shareAlerts$).pipe(
    tap((a) => notify("alert", a.message)),
);
`.trim();

export const NAS_DEMO_VIEW_SOURCE = `
import { useEffect, useState } from "react";
import {
    fanSetTargetTemp,
    filesRead,
    metricsWatch,
    serviceRestart,
    sharesList,
} from "@wyco/nas";
import { watcher$ } from "@wyco/app";

export default function NasDashboard() {
    const [metrics, setMetrics] = useState<{ cpuPct: number; tempC: number } | null>(null);
    const [shares, setShares] = useState<Array<{ name: string; usedPct: number }>>([]);
    const [alerts, setAlerts] = useState<Array<{ kind: string; message: string }>>([]);
    const [fileContent, setFileContent] = useState<string>("");
    const [targetTemp, setTargetTemp] = useState<number>(55);
    const [actionMsg, setActionMsg] = useState<string>("");

    useEffect(() => {
        const s1 = metricsWatch({ intervalMs: 2000 }).subscribe(setMetrics);
        const s2 = sharesList({}).subscribe(setShares);
        const s3 = watcher$.subscribe((a) => setAlerts((prev) => [a, ...prev].slice(0, 8)));
        return () => {
            s1.unsubscribe();
            s2.unsubscribe();
            s3.unsubscribe();
        };
    }, []);

    const handleReadLog = () => {
        const sub = filesRead({ path: "/mnt/pool0/backups/status.log" }).subscribe({
            next: (res) => setFileContent(res.content),
            error: (err) => setActionMsg(String(err)),
            complete: () => sub.unsubscribe(),
        });
    };

    const handleApplyTemp = async () => {
        try {
            const clamped = Math.min(80, Math.max(30, targetTemp));
            const res = await fanSetTargetTemp({ targetTempC: clamped });
            setActionMsg(res.ok ? \`Fan target set to \${res.appliedTempC}°C\` : "Failed");
        } catch (err) {
            setActionMsg(String(err));
        }
    };

    const handleRestart = async () => {
        setActionMsg("Awaiting approval in Trusted Shell...");
        try {
            const res = await serviceRestart({ name: "smb" });
            setActionMsg(\`Restarted \${res.service} at \${res.restartedAt}\`);
        } catch (err) {
            setActionMsg(\`Denied / Error: \${err instanceof Error ? err.message : String(err)}\`);
        }
    };

    return (
        <div style={{ fontFamily: "system-ui, sans-serif", color: "#e2e8f0", padding: "16px", background: "#0f172a", minHeight: "100vh", boxSizing: "border-box" }}>
            <h2 style={{ margin: "0 0 12px 0", fontSize: "18px" }}>Home NAS Dashboard (Sandboxed View)</h2>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px", marginBottom: "12px" }}>
                <div style={{ background: "#1e293b", padding: "12px", borderRadius: "8px" }}>
                    <div style={{ fontSize: "12px", color: "#94a3b8" }}>Live Sensors</div>
                    <div style={{ fontSize: "20px", fontWeight: 600, marginTop: "4px" }}>
                        {metrics ? \`CPU \${metrics.cpuPct}% · \${metrics.tempC}°C\` : "Connecting..."}
                    </div>
                </div>
                <div style={{ background: "#1e293b", padding: "12px", borderRadius: "8px" }}>
                    <div style={{ fontSize: "12px", color: "#94a3b8" }}>Shares (metadata_only)</div>
                    <ul style={{ margin: "6px 0 0 0", paddingLeft: "16px", fontSize: "13px" }}>
                        {shares.map((s) => (
                            <li key={s.name} style={{ color: s.usedPct >= 90 ? "#f87171" : "#e2e8f0" }}>
                                {s.name}: {s.usedPct}%
                            </li>
                        ))}
                    </ul>
                </div>
            </div>

            <div style={{ background: "#1e293b", padding: "12px", borderRadius: "8px", marginBottom: "12px" }}>
                <div style={{ fontSize: "12px", color: "#94a3b8", marginBottom: "6px" }}>Watcher Alerts (@wyco/app watcher$)</div>
                {alerts.length === 0 ? (
                    <div style={{ fontSize: "13px", color: "#64748b" }}>No alerts yet (start watcher to stream)</div>
                ) : (
                    <ul style={{ margin: 0, paddingLeft: "16px", fontSize: "13px" }}>
                        {alerts.map((a, i) => (
                            <li key={i} style={{ color: "#fbbf24" }}>[{a.kind}] {a.message}</li>
                        ))}
                    </ul>
                )}
            </div>

            <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center", marginBottom: "10px" }}>
                <input
                    type="number"
                    min={30}
                    max={80}
                    value={targetTemp}
                    onChange={(e) => setTargetTemp(Number(e.target.value))}
                    style={{ width: "68px", padding: "6px", borderRadius: "6px", border: "1px solid #334155", background: "#020617", color: "#fff" }}
                />
                <button onClick={handleApplyTemp} style={{ padding: "6px 10px", borderRadius: "6px", border: "none", background: "#2563eb", color: "#fff", cursor: "pointer" }}>
                    Set Fan Target (30–80°C)
                </button>
                <button onClick={handleReadLog} style={{ padding: "6px 10px", borderRadius: "6px", border: "none", background: "#334155", color: "#fff", cursor: "pointer" }}>
                    Read Backup Log
                </button>
                <button onClick={handleRestart} style={{ padding: "6px 10px", borderRadius: "6px", border: "none", background: "#dc2626", color: "#fff", cursor: "pointer" }}>
                    Restart SMB (Confirm)
                </button>
            </div>

            {actionMsg && <div style={{ fontSize: "13px", color: "#38bdf8", marginBottom: "8px" }}>{actionMsg}</div>}
            {fileContent && (
                <pre style={{ background: "#020617", padding: "10px", borderRadius: "6px", fontSize: "12px", overflowX: "auto" }}>
                    {fileContent}
                </pre>
            )}
        </div>
    );
}
`.trim();
