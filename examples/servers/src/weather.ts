import { createServer, request } from "@wyco/sdk";
import { z } from "zod";

const Hour = z.object({
    time: z.string().describe("Start of the hour in the location's local time, ISO 8601 with UTC offset"),
    temperatureC: z.number().nullable(),
    humidityPercent: z.number().nullable(),
    windKmh: z.number().nullable(),
    rainChancePercent: z.number().nullable(),
});

const Series = z.array(z.number().nullable());

/** Lets only numbers and times through, so nobody can put words into a forecast. */
const OpenMeteo = z.object({
    utc_offset_seconds: z.number(),
    hourly: z.object({
        time: z.array(z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d$/)),
        temperature_2m: Series,
        relative_humidity_2m: Series,
        wind_speed_10m: Series,
        precipitation_probability: Series,
    }),
});

function utcOffset(seconds: number): string {
    const minutes = Math.abs(seconds) / 60;
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${seconds < 0 ? "-" : "+"}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

const weather = createServer("weather", { description: "Forecasts from Open-Meteo" });

weather.register(
    request("hourly", {
        description:
            "Hourly weather forecast for a location. hours[0] is the current hour and the rest are upcoming. Never includes past hours.",
        // The coordinates are sent to Open-Meteo. Not `untrusted`, because no text comes back
        labels: ["external"],
        input: z.object({
            latitude: z.number().min(-90).max(90),
            longitude: z.number().min(-180).max(180),
            hours: z.number().int().min(1).max(48).default(12).describe("How many hours to return"),
        }),
        output: z.object({ hours: z.array(Hour) }),
        handler: async ({ signal }, { latitude, longitude, hours }) => {
            const url = new URL("https://api.open-meteo.com/v1/forecast");
            url.searchParams.set("latitude", String(latitude));
            url.searchParams.set("longitude", String(longitude));
            url.searchParams.set("timezone", "auto");
            url.searchParams.set("forecast_hours", String(hours));
            url.searchParams.set(
                "hourly",
                "temperature_2m,relative_humidity_2m,wind_speed_10m,precipitation_probability",
            );

            const response = await fetch(url, {
                signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
            });
            if (!response.ok) {
                throw new Error(`Open-Meteo responded with ${response.status}`);
            }

            const { data } = OpenMeteo.safeParse(await response.json());
            if (!data) {
                throw new Error("Open-Meteo sent something other than a forecast");
            }

            const { hourly, utc_offset_seconds } = data;
            const offset = utcOffset(utc_offset_seconds);
            return {
                hours: hourly.time.map((time, i) => ({
                    time: `${time}:00${offset}`,
                    temperatureC: hourly.temperature_2m[i] ?? null,
                    humidityPercent: hourly.relative_humidity_2m[i] ?? null,
                    windKmh: hourly.wind_speed_10m[i] ?? null,
                    rainChancePercent: hourly.precipitation_probability[i] ?? null,
                })),
            };
        },
    }),
);

await weather.serve();
