import type { BoundaryAttestation, CapabilityDescriptor } from "@wyco/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
    DAEMON_URL,
    NotPairedError,
    fetchCatalogue,
    fetchNotifications,
    fetchRequests,
    fetchSources,
    fetchUnits,
    fetchViewJson,
    type PendingRequests,
    type SourceStatus,
    type UnitNotification,
    type UnitSummary,
    type ViewJsonEntry,
} from "./api.js";

const NO_REQUESTS: PendingRequests = { requests: [], errors: [], agent_access: {} };

export interface DaemonEvents {
    onOpenUnit: (unitId: string, input: Record<string, unknown>) => void;
    onUnitInput: (unitId: string, input: Record<string, unknown>) => void;
}

/** Everything the shell knows about the daemon, kept current by its event stream and a slow poll. */
export function useDaemon(onUnpaired: () => void, events: DaemonEvents) {
    const [caps, setCaps] = useState<ReadonlyMap<string, CapabilityDescriptor>>(new Map());
    const [attestation, setAttestation] = useState<BoundaryAttestation | null>(null);
    const [sources, setSources] = useState<SourceStatus[]>([]);
    const [units, setUnits] = useState<UnitSummary[] | null>(null);
    const [pending, setPending] = useState<PendingRequests>(NO_REQUESTS);
    const [results, setResults] = useState<ViewJsonEntry[]>([]);
    const [messages, setMessages] = useState<UnitNotification[]>([]);
    const [offline, setOffline] = useState(false);

    const eventsRef = useRef(events);
    eventsRef.current = events;

    const guard = useCallback(
        async (work: () => Promise<void>) => {
            try {
                await work();
                setOffline(false);
            } catch (err) {
                if (err instanceof NotPairedError) {
                    onUnpaired();
                } else {
                    setOffline(true);
                }
            }
        },
        [onUnpaired],
    );

    const refresh = useCallback(
        () =>
            guard(async () => {
                const [nextUnits, nextPending, nextSources] = await Promise.all([
                    fetchUnits(),
                    fetchRequests(),
                    fetchSources(),
                ]);
                setUnits(nextUnits);
                // What a removed unit said goes with it: another unit may get its ID later
                const ids = new Set(nextUnits.map(({ id }) => id));
                setMessages((all) =>
                    all.every((n) => ids.has(n.unit_id)) ? all : all.filter((n) => ids.has(n.unit_id)),
                );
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
                setMessages(notes);
                setResults(entries);
            });

        const es = new EventSource(`${DAEMON_URL}/events/sse`);
        const on = <T,>(name: string, handle: (data: T) => void) =>
            es.addEventListener(name, (ev) =>
                handle(JSON.parse((ev as MessageEvent<string>).data) as T),
            );
        // Also fires after a reconnect, so nothing sent while disconnected is missed
        es.addEventListener("open", () => void loadAll());
        on<UnitNotification>("notify", (n) =>
            setMessages((prev) =>
                prev.some((p) => p.id === n.id) ? prev : [...prev, n].slice(-200),
            ),
        );
        on<ViewJsonEntry>("view_json", (e) =>
            setResults((prev) => (prev.some((p) => p.id === e.id) ? prev : [...prev, e].slice(-100))),
        );
        on("requests", () => void refresh());
        on("units", () => void refresh());
        // A source was started again, and describes something differently
        on("catalogue", () => void loadAll());
        type UnitEvent = { unit_id: string; input: Record<string, unknown> };
        on<UnitEvent>("open_unit", (e) => eventsRef.current.onOpenUnit(e.unit_id, e.input));
        on<UnitEvent>("unit_input", (e) => eventsRef.current.onUnitInput(e.unit_id, e.input));

        void loadAll();
        void refresh();
        const poll = setInterval(() => void refresh(), 5000);
        return () => {
            es.close();
            clearInterval(poll);
        };
    }, [guard, refresh]);

    const notifications = useMemo(() => [...messages].sort((a, b) => b.at - a.at), [messages]);

    return { caps, attestation, sources, units, pending, results, notifications, offline, refresh };
}
