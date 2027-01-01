import type { BoundaryAttestation, CapabilityDescriptor } from "@wyco/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
    NotPairedError,
    fetchAgentRules,
    fetchCatalogue,
    fetchDevices,
    fetchNotifications,
    fetchRequests,
    fetchSources,
    fetchUnits,
    fetchViewJson,
    isPageOutdated,
    type AgentRules,
    type DeviceStatus,
    type PendingRequests,
    type SourceStatus,
    type UnitNotification,
    type UnitSummary,
    type ViewJsonEntry,
} from "./api.js";
import { pageConnection } from "./pageConnection.js";

const NO_REQUESTS: PendingRequests = { requests: [], errors: [] };
const NO_RULES: AgentRules = { actions: [], denied: [] };

export interface DaemonEvents {
    onOpenUnit: (unitId: string, input: Record<string, unknown>) => void;
    onUnitInput: (unitId: string, input: Record<string, unknown>) => void;
}

/** Everything the shell knows about the daemon, kept current by its event stream and a slow poll. */
export function useDaemon(onUnpaired: () => void, events: DaemonEvents) {
    const [caps, setCaps] = useState<ReadonlyMap<string, CapabilityDescriptor>>(new Map());
    const [attestation, setAttestation] = useState<BoundaryAttestation | null>(null);
    const [sources, setSources] = useState<SourceStatus[]>([]);
    const [devices, setDevices] = useState<DeviceStatus[]>([]);
    const [units, setUnits] = useState<UnitSummary[] | null>(null);
    const [pending, setPending] = useState<PendingRequests>(NO_REQUESTS);
    const [agentRules, setAgentRules] = useState<AgentRules>(NO_RULES);
    const [results, setResults] = useState<ViewJsonEntry[]>([]);
    const [messages, setMessages] = useState<UnitNotification[]>([]);
    const [offline, setOffline] = useState(false);
    const [outdated, setOutdated] = useState(false);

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
                const [nextUnits, nextPending, nextSources, nextDevices, nextRules] = await Promise.all([
                    fetchUnits(),
                    fetchRequests(),
                    fetchSources(),
                    fetchDevices(),
                    fetchAgentRules(),
                ]);
                setUnits(nextUnits);
                // What a removed unit said goes with it: another unit may get its ID later
                const ids = new Set(nextUnits.map(({ id }) => id));
                setMessages((all) =>
                    all.every((n) => ids.has(n.unit_id)) ? all : all.filter((n) => ids.has(n.unit_id)),
                );
                setPending(nextPending);
                setSources(nextSources);
                setDevices(nextDevices);
                setAgentRules(nextRules);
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

        type UnitEvent = { unit_id: string; input: Record<string, unknown> };
        // Also after it had to connect again, so nothing sent meanwhile is missed. wyco may have been updated
        // by then, and this page doesn't fit it any more
        const onOpen = () => {
            void loadAll();
            void guard(async () => setOutdated(await isPageOutdated()));
        };
        const disconnect = pageConnection.start(onOpen, {
            notify: (n: UnitNotification) =>
                setMessages((prev) => (prev.some((p) => p.id === n.id) ? prev : [...prev, n].slice(-200))),
            view_json: (e: ViewJsonEntry) =>
                setResults((prev) => (prev.some((p) => p.id === e.id) ? prev : [...prev, e].slice(-100))),
            requests: () => void refresh(),
            units: () => void refresh(),
            agents: () => void refresh(),
            devices: () => void refresh(),
            // A source was started again, and describes something differently
            catalogue: () => void loadAll(),
            open_unit: (e: UnitEvent) => eventsRef.current.onOpenUnit(e.unit_id, e.input),
            unit_input: (e: UnitEvent) => eventsRef.current.onUnitInput(e.unit_id, e.input),
        });

        void loadAll();
        void refresh();
        const poll = setInterval(() => void refresh(), 5000);
        return () => {
            disconnect();
            clearInterval(poll);
        };
    }, [guard, refresh]);

    const notifications = useMemo(() => [...messages].sort((a, b) => b.at - a.at), [messages]);

    return {
        caps,
        attestation,
        sources,
        devices,
        units,
        pending,
        agentRules,
        results,
        notifications,
        offline,
        outdated,
        refresh,
    };
}
