import { createServer, request, stream } from "@wyco/sdk";
import { on } from "node:events";
import z from "zod";

const finnhub = createServer("finnhub", { description: "FinnHub's market APIs" });

type FinnhubTrade = { p: number; s: string; t: number; v: number };

const toTrade = (t: FinnhubTrade) => ({
    symbol: t.s,
    lastPrice: t.p,
    unixTimestampMs: t.t,
    volume: t.v,
});

const getKey = () => {
    const key = process.env.FINNHUB_API_KEY;
    if (!key) {
        throw new Error("FINNHUB_API_KEY is not set");
    }
    return key;
};

finnhub.register(
    request("market-news", {
        description: "Get the latest market news",
        labels: ["untrusted", "external"],
        input: z.object({
            category: z
                .enum(["general", "forex", "crypto", "merger"])
                .default("general")
                .describe("general, forex, crypto or merger"),
            minId: z.number().optional(),
        }),
        output: z.array(
            z.object({
                category: z.string(),
                datetime: z.number(),
                headline: z.string(),
                id: z.number(),
                image: z.string().optional(),
                related: z.string(),
                source: z.string(),
                summary: z.string(),
                url: z.string(),
            }),
        ),
        handler: async ({ signal }, { category, minId }) => {
            const key = getKey();

            const url = new URL("https://finnhub.io/api/v1/news");
            url.searchParams.set("category", category);
            if (minId) {
                url.searchParams.set("minId", String(minId));
            }
            url.searchParams.set("token", key);

            const response = await fetch(url.toString(), { signal });
            if (!response.ok) {
                throw new Error(`Finnhub responded with ${response.status}`);
            }
            return (await response.json()) as any;
        },
    }),
);

finnhub.register(
    request("quote", {
        description: "Get the latest quote for a symbol",
        labels: ["external"],
        input: z.object({ symbol: z.string().min(1).max(10).describe('Ticker, such as "AAPL"') }),
        output: z.object({
            symbol: z.string(),
            price: z.number(),
            changePercent: z.number().describe("Since the previous close"),
        }),
        handler: async ({ signal }, { symbol }) => {
            const key = getKey();

            const url = new URL("https://finnhub.io/api/v1/quote");
            url.searchParams.set("symbol", symbol);
            url.searchParams.set("token", key);

            const response = await fetch(url.toString(), { signal });
            if (!response.ok) {
                throw new Error(`Finnhub responded with ${response.status}`);
            }
            const data = (await response.json()) as any;
            return {
                symbol,
                price: data.c,
                changePercent: data.dp,
            };
        },
    }),
);

finnhub.register(
    stream("trades", {
        description: "Stream real-time trades for a list of symbols",
        labels: ["external"],
        input: z.object({
            symbols: z.array(z.string().min(1).max(25).describe('Tickers, such as "AAPL"')),
        }),
        output: z.object({
            data: z.array(
                z.object({
                    symbol: z.string(),
                    lastPrice: z.number(),
                    unixTimestampMs: z.number(),
                    volume: z.number(),
                }),
            ),
            type: z.literal("trade"),
        }),
        handler: async function* ({ signal }, { symbols }) {
            const key = getKey();

            const ws = new WebSocket(`wss://ws.finnhub.io?token=${key}`);
            ws.addEventListener("open", () => {
                for (const symbol of symbols) {
                    ws.send(JSON.stringify({ type: "subscribe", symbol }));
                }
            });

            const lost = new AbortController();
            ws.addEventListener("error", () =>
                lost.abort(new Error("The connection to Finnhub failed.")),
            );
            ws.addEventListener("close", (event) => {
                lost.abort(
                    new Error(
                        `Finnhub closed the connection (code ${event.code}${event.reason ? `: ${event.reason}` : ""}).`,
                    ),
                );
            });

            try {
                for await (const [event] of on(ws, "message", {
                    signal: AbortSignal.any([signal, lost.signal]),
                })) {
                    const message = JSON.parse(String((event as MessageEvent).data));
                    if (message.type === "error") {
                        throw new Error(`Finnhub: ${message.msg}`);
                    }
                    if (message.type === "trade") {
                        yield {
                            type: "trade" as const,
                            data: (message.data as FinnhubTrade[]).map(toTrade),
                        };
                    }
                }
            } catch (error) {
                if (lost.signal.aborted && !signal.aborted) {
                    throw lost.signal.reason;
                }
                throw error;
            } finally {
                ws.close();
            }
        },
    }),
);

await finnhub.serve();
