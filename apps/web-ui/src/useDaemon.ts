import type { BoundaryAttestation, CapabilityDescriptor } from "@wyco/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
    DAEMON_URL,
    NotPairedError,
    fetchApps,
    fetchCatalogue,
    fetchNotifications,
    fetchRequests,
    fetchSources,
    fetchViewJson,
    type AppSummary,
    type PendingRequests,
    type SourceStatus,
    type ViewJsonEntry,
    type WatcherNotification,
} from "./api.js";

const NO_REQUESTS: PendingRequests = { requests: [], errors: [], agent_access: {} };
const MAX_VIEW_NOTES_PER_MINUTE = 30;

export interface DaemonEvents {
    onOpenApp: (appId: string, props: Record<string, unknown>) => void;
    onAppProps: (appId: string, props: Record<string, unknown>) => void;
}

/** Everything the shell knows about the daemon, kept current by its event stream and a slow poll. */
export function useDaemon(onUnpaired: () => void, events: DaemonEvents) {
    const [caps, setCaps] = useState<ReadonlyMap<string, CapabilityDescriptor>>(new Map());
    const [attestation, setAttestation] = useState<BoundaryAttestation | null>(null);
    const [sources, setSources] = useState<SourceStatus[]>([]);
    const [apps, setApps] = useState<AppSummary[] | null>(null);
    const [pending, setPending] = useState<PendingRequests>(NO_REQUESTS);
    const [results, setResults] = useState<ViewJsonEntry[]>([]);
    const [daemonNotes, setDaemonNotes] = useState<WatcherNotification[]>([]);
    const [viewNotes, setViewNotes] = useState<WatcherNotification[]>([]);
    const [offline, setOffline] = useState(false);

    const eventsRef = useRef(events);
    eventsRef.current = events;

    const guard = useCallback(
        async (work: () => Promise<void>) => {
            try {
                await work();
                setOffline(false);
            } catch (err) {
                if (err instanceof NotPairedError) onUnpaired();
                else setOffline(true);
            }
        },
        [onUnpaired],
    );

    const refresh = useCallback(
        () =>
            guard(async () => {
                const [nextApps, nextPending, nextSources] = await Promise.all([
                    fetchApps(),
                    fetchRequests(),
                    fetchSources(),
                ]);
                setApps(nextApps);
                // What a removed app said goes with it: another app may get its ID later
                const ids = new Set(nextApps.map(({ id }) => id));
                const ofListed = (notes: WatcherNotification[]) =>
                    notes.every((n) => ids.has(n.app_id)) ? notes : notes.filter((n) => ids.has(n.app_id));
                setDaemonNotes(ofListed);
                setViewNotes(ofListed);
                setPending(nextPending);
                setSources(nextSources);
            }),
        [guard],
    );

    useEffect(() => {
        const loadAll = () =>
            guard(async () => {
                const [catalogue, notes, entries] = await Promise.all([
                    fetchCatalogue(),
                    fetchNotifications(),
                    fetchViewJson(),
                ]);
                setCaps(new Map(catalogue.capabilities.map((c) => [c.id, c])));
                setAttestation(catalogue.attestation);
                setDaemonNotes(notes);
                setResults(entries);
            });

        const es = new EventSource(`${DAEMON_URL}/events/sse`);
        const on = <T,>(name: string, handle: (data: T) => void) =>
            es.addEventListener(name, (ev) =>
                handle(JSON.parse((ev as MessageEvent<string>).data) as T),
            );
        // Also fires after a reconnect, so nothing sent while disconnected is missed
        es.addEventListener("open", () => void loadAll());
        on<WatcherNotification>("notify", (n) =>
            setDaemonNotes((prev) =>
                prev.some((p) => p.id === n.id) ? prev : [...prev, n].slice(-200),
            ),
        );
        on<ViewJsonEntry>("view_json", (e) =>
            setResults((prev) => (prev.some((p) => p.id === e.id) ? prev : [...prev, e].slice(-100))),
        );
        on("requests", () => void refresh());
        on("apps", () => void refresh());
        // A source was started again, and describes something differently
        on("catalogue", () => void loadAll());
        type AppEvent = { app_id: string; props?: Record<string, unknown> };
        on<AppEvent>("open_app", (e) => eventsRef.current.onOpenApp(e.app_id, e.props ?? {}));
        on<AppEvent>("app_props", (e) => eventsRef.current.onAppProps(e.app_id, e.props ?? {}));

        void loadAll();
        void refresh();
        const poll = setInterval(() => void refresh(), 5000);
        return () => {
            es.close();
            clearInterval(poll);
        };
    }, [guard, refresh]);

    /** Notifications from an open view never pass through the daemon, so they are limited here. */
    const addViewNote = useCallback((appId: string, level: string, message: string) => {
        const note: WatcherNotification = {
            id: crypto.randomUUID(),
            app_id: appId,
            level: level === "alert" || level === "warn" ? level : "info",
            message: String(message).slice(0, 1000),
            at: Date.now(),
        };
        setViewNotes((prev) => {
            const recent = prev.filter((n) => n.app_id === appId && note.at - n.at < 60_000);
            return recent.length < MAX_VIEW_NOTES_PER_MINUTE ? [...prev, note].slice(-200) : prev;
        });
    }, []);

    const notifications = useMemo(
        () => [...daemonNotes, ...viewNotes].sort((a, b) => b.at - a.at),
        [daemonNotes, viewNotes],
    );

    return {
        caps, attestation, sources, apps, pending, results, notifications, offline, refresh, addViewNote,
    };
}
