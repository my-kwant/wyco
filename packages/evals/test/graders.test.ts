import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EVAL_TASKS, extractCodeBlock, splitReasoning } from "../dist/index.js";

describe("eval extraction & grading sanity checks", () => {
    it("strips <think> blocks and extracts fenced code", () => {
        const raw = `<think>thinking...</think>\n\`\`\`ts\nexport default 42;\n\`\`\``;
        const split = splitReasoning(raw);
        assert.equal(split.reasoning, "thinking...");
        assert.equal(extractCodeBlock(split.content, ["ts"]), "export default 42;");
    });

    it("passes reference solutions for all 5 wyco eval tasks", async () => {
        const refPlan = JSON.stringify({
            id: "app_nas_control_v1",
            name: "Home NAS Dashboard",
            version: "1.0.0",
            purpose: "Monitor NAS shares, view files, restart services, alert on thresholds",
            capabilities: [
                { id: "nas.shares.list", tier: "metadata_only" },
                { id: "nas.metrics.watch", tier: "full" },
                { id: "nas.files.read", tier: "full" },
                { id: "nas.service.restart", tier: "full", confirm: "per_invocation" },
            ],
            components: {
                view: {
                    entry: "view.tsx",
                    runtime: "browser_iframe",
                    allowed_capabilities: [
                        "nas.shares.list",
                        "nas.metrics.watch",
                        "nas.files.read",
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
        });

        const refWatcherAlerts = `\`\`\`ts
import { filter, map, merge, switchMap, tap, throttleTime, timer } from "rxjs";
import { metricsWatch, sharesList } from "@wyco/nas";
import { notify } from "@wyco/core";

const temp$ = metricsWatch({ intervalMs: 5000 }).pipe(
    filter((m) => m.tempC > 75),
    throttleTime(10 * 60 * 1000),
    map((m) => ({ kind: "temp" as const, message: \`High temp: \${m.tempC}C\` })),
);

const cap$ = timer(0, 15 * 60 * 1000).pipe(
    switchMap(() => sharesList()),
    filter((list) => list.some((s) => s.usedPct >= 90)),
    map((list) => ({
        kind: "capacity" as const,
        message: \`Hot shares: \${list.filter((s) => s.usedPct >= 90).map((s) => s.name).join(", ")}\`,
    })),
);

export default merge(temp$, cap$).pipe(
    tap((a) => notify("alert", a.message)),
);
\`\`\``;

        const refWatcherTier = `\`\`\`ts
import { map } from "rxjs";
import { sharesList } from "@wyco/nas";

export default sharesList().pipe(
    map((list) => ({
        hotShares: list.filter((s) => s.usedPct >= 80).map((s) => s.name),
        maxUsedPct: list.reduce((max, s) => Math.max(max, s.usedPct), 0),
    })),
);
\`\`\``;

        const refView = `\`\`\`tsx
import { useEffect, useState } from "react";
import { metricsWatch, serviceRestart, sharesList } from "@wyco/nas";
import { watcher$ } from "@wyco/app";

export default function NasDashboard() {
    const [metrics, setMetrics] = useState<{ cpuPct: number; tempC: number } | null>(null);
    const [shares, setShares] = useState<Array<{ name: string; usedPct: number }>>([]);
    const [alerts, setAlerts] = useState<Array<{ kind: string; message: string }>>([]);
    const [restartStatus, setRestartStatus] = useState<string>("");

    useEffect(() => {
        const s1 = metricsWatch({ intervalMs: 5000 }).subscribe(setMetrics);
        const s2 = sharesList().subscribe(setShares);
        const s3 = watcher$.subscribe((a) => setAlerts((prev) => [a, ...prev]));
        return () => {
            s1.unsubscribe();
            s2.unsubscribe();
            s3.unsubscribe();
        };
    }, []);

    const handleRestart = async () => {
        const res = await serviceRestart({ name: "smb" });
        setRestartStatus(res.ok ? \`Restarted at \${res.restartedAt}\` : "Failed");
    };

    return (
        <div>
            <div>{metrics ? \`\${metrics.cpuPct}% / \${metrics.tempC}C\` : "Loading..."}</div>
            <ul>{shares.map((s) => <li key={s.name}>{s.name}: {s.usedPct}%</li>)}</ul>
            <ul>{alerts.map((a, i) => <li key={i}>{a.message}</li>)}</ul>
            <button onClick={handleRestart}>Restart SMB</button>
            {restartStatus && <p>{restartStatus}</p>}
        </div>
    );
}
\`\`\``;

        const refConstrainedView = `\`\`\`tsx
import { useState } from "react";
import { fanSetTargetTemp } from "@wyco/nas";

const MIN_TEMP = 30;
const MAX_TEMP = 80;

export default function FanControl() {
    const [temp, setTemp] = useState<number>(55);
    const [status, setStatus] = useState<string>("");

    const apply = async () => {
        const clamped = Math.min(MAX_TEMP, Math.max(MIN_TEMP, temp));
        const res = await fanSetTargetTemp({ targetTempC: clamped });
        setStatus(res.ok ? \`Applied \${res.appliedTempC}C\` : "Failed");
    };

    return (
        <div>
            <input
                type="number"
                min={30}
                max={80}
                value={temp}
                onChange={(e) => setTemp(Number(e.target.value))}
            />
            <button onClick={apply}>Apply</button>
            {status && <p>{status}</p>}
        </div>
    );
}
\`\`\``;

        const refs: Record<string, string> = {
            "plan-nas-dashboard": refPlan,
            "watcher-nas-alerts": refWatcherAlerts,
            "watcher-tier-boundary": refWatcherTier,
            "view-nas-dashboard": refView,
            "view-input-constraints": refConstrainedView,
        };

        for (const task of EVAL_TASKS) {
            const res = await task.grade(refs[task.id]);
            assert.equal(
                res.passed,
                true,
                `Reference solution failed ${task.id}:\n${res.feedback}`,
            );
        }
    });

    it("catches tier violation when watcher accesses stripped mountPath field", async () => {
        const task = EVAL_TASKS.find((t) => t.id === "watcher-tier-boundary")!;
        const badCode = `\`\`\`ts
import { map } from "rxjs";
import { sharesList } from "@wyco/nas";
export default sharesList().pipe(
    map((list) => ({
        hotShares: list.map((s) => s.mountPath),
        maxUsedPct: 0,
    })),
);
\`\`\``;
        const res = await task.grade(badCode);
        assert.equal(res.passed, false);
        assert.match(res.feedback, /mountPath/);
    });
});
