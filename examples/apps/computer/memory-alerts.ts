import { distinctUntilChanged, filter, map, scan, tap } from "rxjs";
import { notify } from "@wyco/core";
import { telemetry } from "@wyco/host";

/** In percent. It has to fall below the second one before the next message, or there would be many. */
const FULL = 90;
const FINE_AGAIN = 80;

export default () =>
    telemetry({ pollIntervalMs: 5000 }).pipe(
        map(({ memory }) => memory.usedPercent),
        scan((last, used) => ({ used, isFull: used >= (last.isFull ? FINE_AGAIN : FULL) }), { used: 0, isFull: false }),
        distinctUntilChanged((a, b) => a.isFull === b.isFull),
        filter(({ isFull }) => isFull),
        map(({ used }) => ({ message: `Memory is ${Math.round(used)}% full` })),
        tap(({ message }) => notify({ level: "alert", message })),
    );
