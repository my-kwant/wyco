import fs from "node:fs/promises";
import os from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { createServer, stream } from "@wyco/sdk";
import { z } from "zod";

const GIB = 1024 ** 3;
const round1 = (n: number) => Math.round(n * 10) / 10;
const toGiB = (bytes: number) => round1(bytes / GIB);

const cpuTimes = () =>
    os.cpus().reduce(
        (sum, { times }) => ({
            idle: sum.idle + times.idle,
            total: sum.total + Object.values(times).reduce((a, b) => a + b, 0),
        }),
        { idle: 0, total: 0 },
    );

/** Linux only; elsewhere the caller falls back to node:os and reports no swap. */
async function memInfo(): Promise<Map<string, number>> {
    const text = await fs.readFile("/proc/meminfo", "utf8").catch(() => "");
    return new Map(
        [...text.matchAll(/^(\w+):\s+(\d+) kB$/gm)].map((m) => [m[1]!, Number(m[2]) * 1024]),
    );
}

async function osName(): Promise<string> {
    const text = await fs.readFile("/etc/os-release", "utf8").catch(() => "");
    return /^NAME="?([^"\n]+)/m.exec(text)?.[1] ?? os.type();
}

const host = createServer("host", { description: "The computer running wyco" });

host.register(
    stream("telemetry", {
        description: "Live CPU, memory and swap usage of this computer",
        input: z.object({
            // The minimum matters: each reading does real work, so 0 would be a busy loop.
            pollIntervalMs: z.number().int().min(1000).max(60_000).default(2000),
        }),
        output: z.object({
            os: z.object({
                hostName: z.string(),
                name: z.string().describe('Such as "Ubuntu"'),
                kernel: z.string(),
                arch: z.string(),
            }),
            cpu: z.object({
                name: z.string().describe("Maker and product name, ready to display"),
                threads: z.number().describe("Logical cores"),
                loadPercent: z.number().describe("How busy the CPU is, 0 to 100"),
                clockGHz: z.number().describe("Current average clock speed"),
            }),
            memory: z.object({
                usedGiB: z.number().describe("In use by programs, excluding cache"),
                totalGiB: z.number(),
                usedPercent: z.number().describe("0 to 100"),
            }),
            swap: z.object({ usedGiB: z.number(), totalGiB: z.number() }),
        }),
        handler: async function* ({ signal }, { pollIntervalMs }) {
            const about = {
                hostName: os.hostname(),
                name: await osName(),
                kernel: os.release(),
                arch: os.arch(),
            };
            try {
                let before = cpuTimes();
                await sleep(250, undefined, { signal }); // load is a difference between two readings

                while (!signal.aborted) {
                    const now = cpuTimes();
                    const span = now.total - before.total;
                    const load = span > 0 ? 100 * (1 - (now.idle - before.idle) / span) : 0;
                    before = now;

                    const cpus = os.cpus();
                    const mem = await memInfo();
                    const total = mem.get("MemTotal") ?? os.totalmem();
                    const used = total - (mem.get("MemAvailable") ?? os.freemem());
                    const swapTotal = mem.get("SwapTotal") ?? 0;

                    yield {
                        os: about,
                        cpu: {
                            name: cpus[0]?.model.trim() ?? "Unknown",
                            threads: cpus.length,
                            loadPercent: round1(load),
                            clockGHz: round1(
                                cpus.reduce((a, c) => a + c.speed, 0) / Math.max(1, cpus.length) / 1000,
                            ),
                        },
                        memory: {
                            usedGiB: toGiB(used),
                            totalGiB: toGiB(total),
                            usedPercent: round1((used / total) * 100),
                        },
                        swap: {
                            usedGiB: toGiB(swapTotal - (mem.get("SwapFree") ?? 0)),
                            totalGiB: toGiB(swapTotal),
                        },
                    };
                    await sleep(pollIntervalMs, undefined, { signal });
                }
            } catch (err) {
                if (!signal.aborted) {
                    throw err;
                }
            }
        },
    }),
);

await host.serve();
