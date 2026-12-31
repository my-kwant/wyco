import { useEffect, useState } from "react";
import type { ObservedValueOf } from "rxjs";
import { hourly } from "@wyco/weather";

type Hour = ObservedValueOf<ReturnType<typeof hourly>>["hours"][number];

const CITIES = {
    Berlin: [52.52, 13.41],
    London: [51.51, -0.13],
    "New York": [40.71, -74.01],
    Singapore: [1.35, 103.82],
    Sydney: [-33.87, 151.21],
} as const;
type City = keyof typeof CITIES;

export default function Weather() {
    const [city, setCity] = useState<City>("New York");
    const [hours, setHours] = useState<Hour[]>([]);
    const [error, setError] = useState("");

    useEffect(() => {
        const [latitude, longitude] = CITIES[city];
        setHours([]);
        setError("");
        const sub = hourly({ latitude, longitude, hours: 12 }).subscribe({
            next: (forecast) => setHours(forecast.hours),
            error: () => setError("The forecast isn't available right now."),
        });
        return () => sub.unsubscribe();
    }, [city]);

    const temperatures = hours.map((hour) => hour.temperatureC ?? 0);
    const low = Math.min(...temperatures);
    const span = Math.max(1, Math.max(...temperatures) - low);

    return (
        <main>
            <div className="flex justify-between items-start gap-3">
                <div>
                    <div className="big">{hours[0] ? `${hours[0].temperatureC}°C` : "–"}</div>
                    <div className="muted">{hours[0] || error ? `Now in ${city}` : "Loading the forecast…"}</div>
                </div>
                <select aria-label="City" value={city} onChange={(e) => setCity(e.target.value as City)}>
                    {Object.keys(CITIES).map((name) => (
                        <option key={name}>{name}</option>
                    ))}
                </select>
            </div>
            {error && <p className="bad">{error}</p>}
            <div className="flex gap-1 mt-4" style={{ height: 132 }}>
                {hours.map((hour, i) => (
                    <div key={hour.time} className="flex-1 flex flex-col justify-end text-center text-xs">
                        <span>{Math.round(temperatures[i]!)}°</span>
                        <div
                            className="bg-accent rounded my-1"
                            style={{ height: 12 + (60 * (temperatures[i]! - low)) / span }}
                        />
                        <span className="muted">{hour.time.slice(11, 13)}</span>
                    </div>
                ))}
            </div>
        </main>
    );
}
