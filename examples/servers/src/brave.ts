import { createServer, request } from "@wyco/sdk";
import { z } from "zod";

const ENDPOINT = "https://api.search.brave.com/res/v1/llm/context";

const Results = z.object({
    grounding: z.object({
        generic: z.array(
            z.object({ url: z.string(), title: z.string(), snippets: z.array(z.string()) }),
        ),
    }),
});

const brave = createServer("brave", { description: "Brave Search" });

brave.register(
    request("news", {
        description: "Search recent news articles",
        labels: ["untrusted", "external"], // the query is sent to Brave
        input: z.object({
            query: z.string().min(1).max(400),
            count: z.number().int().min(1).max(50).default(10),
        }),
        output: Results,
        handler: async ({ signal }, { query, count }) => {
            const key = process.env.BRAVE_SEARCH_API_KEY;
            if (!key) {
                throw new Error("BRAVE_SEARCH_API_KEY is not set");
            }

            const response = await fetch(ENDPOINT, {
                method: "POST",
                headers: {
                    Accept: "application/json",
                    "Content-Type": "application/json",
                    "X-Subscription-Token": key,
                },
                body: JSON.stringify({ q: query, count }),
                signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
            });
            if (!response.ok) {
                throw new Error(`Brave Search responded with ${response.status}`);
            }
            return Results.parse(await response.json());
        },
    }),
);

await brave.serve();
