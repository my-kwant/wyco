import { capability, createServer, type WycoServer } from "@wyco/sdk";
import { z } from "zod";

const MOCK_SHARES = [
    {
        name: "media",
        usedPct: 45,
        mountPath: "/mnt/pool0/media",
        quotaBytes: 4_000_000_000_000,
    },
    {
        name: "backups",
        usedPct: 94,
        mountPath: "/mnt/pool0/backups",
        quotaBytes: 8_000_000_000_000,
    },
    {
        name: "photos",
        usedPct: 72,
        mountPath: "/mnt/pool0/photos",
        quotaBytes: 2_000_000_000_000,
    },
];

const MOCK_FILES: Record<string, string> = {
    "/mnt/pool0/media/README.txt": "Home NAS media library — family photos & movies.",
    "/mnt/pool0/backups/status.log": "2026-12-21 OK snapshot_042 (94% pool capacity)",
};

const METRIC_SAMPLES = [
    { cpuPct: 24, tempC: 58 },
    { cpuPct: 68, tempC: 79 },
    { cpuPct: 74, tempC: 82 },
    { cpuPct: 31, tempC: 62 },
];

function sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
        if (signal.aborted) {
            resolve();
            return;
        }
        const onAbort = () => {
            clearTimeout(timer);
            resolve();
        };
        const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        signal.addEventListener("abort", onAbort, { once: true });
    });
}

export function createMockNasServer(): WycoServer {
    const nas = createServer("nas", {
        description: "Home NAS control plane (mock server for wyco NAS Demo)",
        version: "1.0.0",
    });

    nas.register(
        capability("shares.list", {
            description: "List NAS shares and capacity metrics",
            shape: "request",
            labels: ["sensitive"],
            effect: "none",
            input: z.object({}),
            output: z.array(
                z.object({
                    name: z.string().describe("Share name"),
                    usedPct: z.number().min(0).max(100).describe("Used disk capacity percentage"),
                    mountPath: z.string().describe("Internal filesystem mount path"),
                    quotaBytes: z.number().int().nonnegative().describe("Configured share quota in bytes"),
                }),
            ),
            tiers: {
                exists: { reduce: "exists" },
                count: { reduce: "count" },
                metadata_only: { fields: ["name", "usedPct"] },
                full: "*",
            },
            handler: async () => MOCK_SHARES,
        }),
    );

    nas.register(
        capability("files.read", {
            description: "Read a text file stored on the NAS",
            shape: "request",
            labels: ["sensitive"],
            effect: "none",
            input: z.object({
                path: z.string().min(1).describe("Absolute path of the file to read"),
            }),
            output: z.object({
                path: z.string(),
                content: z.string(),
            }),
            handler: async ({ path }) => ({
                path,
                content: MOCK_FILES[path] ?? `[mock file contents for ${path}]`,
            }),
        }),
    );

    nas.register(
        capability("metrics.watch", {
            description: "Stream live NAS CPU and disk temperature sensor readings",
            shape: "stream",
            labels: ["sensitive"],
            effect: "none",
            input: z.object({
                intervalMs: z
                    .number()
                    .int()
                    .min(20)
                    .max(60_000)
                    .default(5000)
                    .describe("Sampling interval in milliseconds"),
            }),
            output: z.object({
                cpuPct: z.number().min(0).max(100).describe("CPU utilization percentage"),
                tempC: z.number().describe("Disk/chassis temperature in Celsius"),
            }),
            handler: async function* ({ intervalMs }, { signal }) {
                let idx = 0;
                while (!signal.aborted) {
                    yield METRIC_SAMPLES[idx % METRIC_SAMPLES.length];
                    idx++;
                    await sleep(intervalMs, signal);
                }
            },
        }),
    );

    nas.register(
        capability("service.restart", {
            description: "Restart a running NAS daemon service",
            shape: "fire",
            labels: [],
            effect: "destructive",
            input: z.object({
                name: z
                    .enum(["smb", "nfs", "plex", "docker"])
                    .describe("NAS service identifier to restart"),
            }),
            output: z.object({
                ok: z.boolean(),
                service: z.string(),
                restartedAt: z.string(),
            }),
            handler: async ({ name }) => ({
                ok: true,
                service: name,
                restartedAt: new Date().toISOString(),
            }),
        }),
    );

    nas.register(
        capability("fan.setTargetTemp", {
            description: "Set the NAS fan controller target temperature",
            shape: "fire",
            labels: [],
            effect: "mutating",
            input: z.object({
                targetTempC: z
                    .number()
                    .min(30)
                    .max(80)
                    .default(55)
                    .describe("Safe operating target temperature in Celsius (30-80°C)"),
            }),
            output: z.object({
                ok: z.boolean(),
                appliedTempC: z.number(),
            }),
            handler: async ({ targetTempC }) => ({
                ok: true,
                appliedTempC: targetTempC,
            }),
        }),
    );

    return nas;
}

const isEntrypoint =
    process.argv[1] !== undefined &&
    import.meta.url === new URL(`file://${process.argv[1]}`).href;

if (isEntrypoint) {
    const nas = createMockNasServer();
    await nas.serve();
}
