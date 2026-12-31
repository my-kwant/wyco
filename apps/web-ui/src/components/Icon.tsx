const PATHS = {
    close: "M5 5l10 10M15 5L5 15",
    grow: "M12 4h4v4M8 16H4v-4M16 4l-5 5M4 16l5-5",
    shrink: "M16 8h-4V4M4 12h4v4M12 8l5-5M8 12l-5 5",
    inbox: "M3 11l2-7h10l2 7v5H3zM3 11h4l1 2h4l1-2h4",
    check: "M4 10.5l4 4 8-9",
    wide: "M3 5h14v10H3zM12 5v10",
    left: "M12 5l-5 5 5 5",
    down: "M5 8l5 5 5-5",
    right: "M8 5l5 5-5 5",
    locked: "M5 9h10v8H5zM7 9V6.5a3 3 0 0 1 6 0V9",
    unlocked: "M5 9h10v8H5zM7 9V6a3 3 0 0 1 5.8-1.1",
    remove: "M4 6h12M8 6V4h4v2M6 6l.7 10h6.6L14 6M8.5 9v4M11.5 9v4",
} as const;

export function Icon({ name }: { name: keyof typeof PATHS }) {
    return (
        <svg className="icon" viewBox="0 0 20 20" aria-hidden="true">
            <path d={PATHS[name]} />
        </svg>
    );
}

export function relativeTime(at: number, now = Date.now()): string {
    const minutes = Math.floor((now - at) / 60_000);
    if (minutes < 1) {
        return "now";
    }
    if (minutes < 60) {
        return `${minutes} min ago`;
    }
    const when = new Date(at);
    const time = when.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    return when.toDateString() === new Date(now).toDateString()
        ? time
        : `${when.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
}

export function Time({ at }: { at: number }) {
    return (
        <time dateTime={new Date(at).toISOString()} title={new Date(at).toLocaleString()}>
            {relativeTime(at)}
        </time>
    );
}
