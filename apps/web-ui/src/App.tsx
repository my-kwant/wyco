import { useCallback, useEffect, useMemo, useState } from "react";
import type {
    BoundaryAttestation,
    CapabilityDescriptor,
    ConfirmationMode,
    DecisionRecord,
} from "@wyco/core";
import {
    DAEMON_URL,
    NotPairedError,
    approveApp,
    decideRequest,
    fetchAppStatus,
    fetchApps,
    fetchAudit,
    fetchCatalogue,
    fetchRequests,
    fetchViewBundle,
    fetchViewJson,
    pairShell,
    planApp,
    startApp,
    stopApp,
    submitAppSource,
    type AppStatusDetail,
    type AppSummary,
    type PendingRequests,
    type ViewJsonEntry,
    type WatcherNotification,
} from "./api.js";
import {
    ConfirmationModal,
    type PendingConfirmation,
} from "./components/ConfirmationModal.js";
import { RequestsPanel } from "./components/RequestsPanel.js";
import { SandboxedViewHost } from "./components/SandboxedViewHost.js";
import {
    NAS_DEMO_MANIFEST,
    NAS_DEMO_VIEW_SOURCE,
    NAS_DEMO_WATCHER_SOURCE,
} from "./nasDemoSeed.js";

type PairState = "checking" | "paired" | "unpaired";

/** Redeems a one-time code from the URL fragment, which browsers never send to a server. */
async function redeemPairingLink(): Promise<void> {
    const code = new URLSearchParams(window.location.hash.slice(1)).get("pair");
    if (!code) return;
    window.history.replaceState(null, "", window.location.pathname);
    await pairShell(code);
}
let pairing: Promise<void> | null = null;

export default function App() {
    const [pairState, setPairState] = useState<PairState>("checking");

    useEffect(() => {
        const check = async () => {
            // Shared so React StrictMode's double effect does not spend the code twice
            pairing ??= redeemPairingLink();
            await pairing.catch(() => {});
            try {
                await fetchRequests();
                setPairState("paired");
            } catch (err) {
                setPairState(err instanceof NotPairedError ? "unpaired" : "paired");
            }
        };
        const onHashChange = () => {
            pairing = null;
            void check();
        };
        void check();
        window.addEventListener("hashchange", onHashChange);
        return () => window.removeEventListener("hashchange", onHashChange);
    }, []);

    if (pairState === "checking") return null;
    if (pairState === "unpaired") {
        return (
            <div className="shell-root">
                <h1>wyco — Trusted Shell</h1>
                <p>This browser is not signed in to the wyco daemon.</p>
                <p>
                    Run <code>pnpm shell:pair</code> in the wyco folder and open the link it prints.
                    Each link works once, for 5 minutes.
                </p>
            </div>
        );
    }
    return <Shell onUnpaired={() => setPairState("unpaired")} />;
}

function Shell({ onUnpaired }: { onUnpaired: () => void }) {
    const [capabilities, setCapabilities] = useState<CapabilityDescriptor[]>([]);
    const [attestation, setAttestation] = useState<BoundaryAttestation | null>(null);
    const [apps, setApps] = useState<AppSummary[]>([]);
    const [selectedAppId, setSelectedAppId] = useState<string | null>(null);
    const [selectedStatus, setSelectedStatus] = useState<AppStatusDetail | null>(null);
    const [mountedView, setMountedView] = useState<{
        appId: string;
        bundle: string;
        props: Record<string, unknown>;
    } | null>(null);
    const [pending, setPending] = useState<PendingRequests | null>(null);
    const [viewJson, setViewJson] = useState<ViewJsonEntry[]>([]);
    const [notifications, setNotifications] = useState<WatcherNotification[]>([]);
    const [audit, setAudit] = useState<DecisionRecord[]>([]);
    const [pendingConfirm, setPendingConfirm] = useState<PendingConfirmation | null>(null);
    const [bannerError, setBannerError] = useState<string | null>(null);

    const capMap = useMemo(
        () => new Map(capabilities.map((c) => [c.id, c])),
        [capabilities],
    );

    const refreshAll = useCallback(async () => {
        try {
            const [cat, appList, reqs, vj, records] = await Promise.all([
                fetchCatalogue(),
                fetchApps(),
                fetchRequests(),
                fetchViewJson(),
                fetchAudit(),
            ]);
            setCapabilities(cat.capabilities);
            setAttestation(cat.attestation);
            setApps(appList);
            setPending(reqs);
            setViewJson(vj);
            setAudit(records.slice(-20).reverse());
            setBannerError(null);

            const targetId = selectedAppId ?? appList[0]?.id ?? null;
            if (targetId) {
                setSelectedAppId(targetId);
                const detail = await fetchAppStatus(targetId);
                setSelectedStatus(detail);
            }
        } catch (err) {
            if (err instanceof NotPairedError) {
                onUnpaired();
                return;
            }
            setBannerError(
                `Cannot reach wyco daemon at ${DAEMON_URL}: ${err instanceof Error ? err.message : String(err)}`,
            );
        }
    }, [selectedAppId, onUnpaired]);

    useEffect(() => {
        void refreshAll();
        const es = new EventSource(`${DAEMON_URL}/events/sse`);
        es.addEventListener("notify", (ev) => {
            const notif = JSON.parse((ev as MessageEvent<string>).data) as WatcherNotification;
            setNotifications((prev) => [notif, ...prev].slice(0, 30));
        });
        es.addEventListener("view_json", (ev) => {
            const entry = JSON.parse((ev as MessageEvent<string>).data) as ViewJsonEntry;
            setViewJson((prev) => [entry, ...prev].slice(0, 30));
        });
        es.addEventListener("requests", () => {
            void fetchRequests()
                .then(setPending)
                .catch(() => {});
        });
        es.addEventListener("open_app", (ev) => {
            const payload = JSON.parse((ev as MessageEvent<string>).data) as {
                app_id: string;
                props: Record<string, unknown>;
            };
            void fetchViewBundle(payload.app_id)
                .then((bundle) => {
                    setSelectedAppId(payload.app_id);
                    setMountedView({ appId: payload.app_id, bundle, props: payload.props ?? {} });
                })
                .catch(() => {});
        });
        es.addEventListener("app_props", (ev) => {
            const payload = JSON.parse((ev as MessageEvent<string>).data) as {
                app_id: string;
                props: Record<string, unknown>;
            };
            setMountedView((prev) =>
                prev && prev.appId === payload.app_id ? { ...prev, props: payload.props } : prev,
            );
        });
        const poll = setInterval(() => void refreshAll(), 4000);
        return () => {
            es.close();
            clearInterval(poll);
        };
    }, [refreshAll]);

    const handleRequestConfirmation = useCallback(
        (
            appId: string,
            capabilityId: string,
            input: unknown,
            required: ConfirmationMode,
            requestId: string,
        ): Promise<boolean> =>
            new Promise((resolve) => {
                setPendingConfirm({
                    appId,
                    capabilityId,
                    input,
                    required,
                    resolve: (approved, typed) => {
                        setPendingConfirm(null);
                        void decideRequest(
                            requestId,
                            "confirmation",
                            approved ? "approve" : "decline",
                            typed,
                        ).then(
                            () => resolve(approved),
                            (err: unknown) => {
                                setBannerError(err instanceof Error ? err.message : String(err));
                                resolve(false);
                            },
                        );
                    },
                });
            }),
        [],
    );

    const handleSeedNasDemo = async () => {
        try {
            await planApp(NAS_DEMO_MANIFEST);
            await submitAppSource(NAS_DEMO_MANIFEST.id, {
                watcher: NAS_DEMO_WATCHER_SOURCE,
                view: NAS_DEMO_VIEW_SOURCE,
            });
            setSelectedAppId(NAS_DEMO_MANIFEST.id);
            await refreshAll();
        } catch (err) {
            setBannerError(err instanceof Error ? err.message : String(err));
        }
    };

    const handleApprove = async (app: AppSummary) => {
        try {
            await approveApp(app.id, app.approval_digest);
        } catch (err) {
            setBannerError(err instanceof Error ? err.message : String(err));
        }
        await refreshAll();
    };

    const handleStart = async (appId: string) => {
        await startApp(appId);
        await refreshAll();
    };

    const handleStop = async (appId: string) => {
        await stopApp(appId);
        if (mountedView?.appId === appId) {
            setMountedView(null);
        }
        await refreshAll();
    };

    const handleMountView = async (appId: string) => {
        const bundle = await fetchViewBundle(appId);
        const appObj = apps.find((a) => a.id === appId);
        setMountedView({ appId, bundle, props: appObj?.props ?? {} });
    };

    return (
        <div className="shell-root">
            <header className="shell-header">
                <div>
                    <h1>wyco — Trusted Shell</h1>
                    <p className="muted">Intent proposes, consent disposes.</p>
                </div>
                <div className="header-actions">
                    <button className="btn btn-primary" onClick={handleSeedNasDemo}>
                        Seed NAS Demo App
                    </button>
                    <button className="btn btn-secondary" onClick={() => void refreshAll()}>
                        Refresh
                    </button>
                </div>
            </header>

            {/* Invariant #1: Honest Boundary Attestation Banner */}
            <section className="attestation-banner">
                <strong>Boundary Attestation:</strong>{" "}
                {attestation
                    ? attestation.ambient_warning
                    : "Connecting to local wyco daemon..."}
            </section>

            {bannerError && <div className="error-banner">{bannerError}</div>}

            <main className="shell-grid">
                {/* Left column: Applications, Approval, & Sandboxed Iframe Host */}
                <section className="panel">
                    <h2>Applications &amp; Consent</h2>
                    {apps.length === 0 ? (
                        <p className="muted">
                            No planned applications yet. Ask an agent to submit a{" "}
                            <code>wyco.json</code> plan via MCP or click{" "}
                            <strong>Seed NAS Demo App</strong>.
                        </p>
                    ) : (
                        apps.map((app) => (
                            <div key={app.id} className="app-card">
                                <div className="app-card-top">
                                    <div>
                                        <strong>{app.manifest.name}</strong>{" "}
                                        <code>{app.id}</code>
                                    </div>
                                    <span className={`badge badge-${app.lifecycle}`}>
                                        {app.lifecycle}
                                    </span>
                                </div>
                                <p className="muted">{app.manifest.purpose}</p>

                                <div className="cap-pills">
                                    {app.manifest.capabilities.length === 0 && (
                                        <span className="pill">
                                            <em>Pure Data View (0 capabilities)</em>
                                        </span>
                                    )}
                                    {app.manifest.capabilities.map((g) => {
                                        const desc = capMap.get(g.id);
                                        return (
                                            <span key={g.id} className="pill">
                                                {g.id} <em>({g.tier})</em>
                                                {desc?.labels.map((l) => (
                                                    <span key={l} className={`tag tag-${l}`}>
                                                        {l}
                                                    </span>
                                                ))}
                                                {g.confirm && g.confirm !== "none" && (
                                                    <span className="tag tag-confirm">
                                                        {g.confirm}
                                                    </span>
                                                )}
                                            </span>
                                        );
                                    })}
                                </div>

                                {app.escalation_reasons.length > 0 && (
                                    <div className="escalation-box">
                                        <strong>Re-approval required:</strong>{" "}
                                        {app.escalation_reasons.join("; ")}
                                    </div>
                                )}

                                {(!app.frozen || app.requires_reapproval) &&
                                    Object.keys(app.props).length > 0 && (
                                        <details>
                                            <summary>Starting props set by the agent</summary>
                                            <pre className="code-box">
                                                {JSON.stringify(app.props, null, 2)}
                                            </pre>
                                        </details>
                                    )}

                                <div className="app-actions">
                                    {(!app.frozen || app.requires_reapproval) && (
                                        <button
                                            className="btn btn-primary"
                                            onClick={() => void handleApprove(app)}
                                        >
                                            Approve &amp; Freeze Manifest
                                        </button>
                                    )}
                                    {app.frozen && app.has_watcher_bundle && !app.watcher_running && (
                                        <button
                                            className="btn btn-ok"
                                            onClick={() => void handleStart(app.id)}
                                        >
                                            Start Deno Watcher
                                        </button>
                                    )}
                                    {app.watcher_running && (
                                        <button
                                            className="btn btn-danger"
                                            onClick={() => void handleStop(app.id)}
                                        >
                                            Kill Watcher
                                        </button>
                                    )}
                                    {app.frozen && app.has_view_bundle && (
                                        <button
                                            className="btn btn-secondary"
                                            onClick={() => void handleMountView(app.id)}
                                        >
                                            Mount Sandboxed View
                                        </button>
                                    )}
                                </div>
                            </div>
                        ))
                    )}

                    {mountedView && (
                        <SandboxedViewHost
                            appId={mountedView.appId}
                            bundleCode={mountedView.bundle}
                            viewProps={mountedView.props}
                            capabilities={capMap}
                            onRequestConfirmation={handleRequestConfirmation}
                            onIframeNotify={(level, message) =>
                                setNotifications((prev) => [
                                    {
                                        app_id: mountedView.appId,
                                        level: level as WatcherNotification["level"],
                                        message,
                                        at: Date.now(),
                                    },
                                    ...prev,
                                ])
                            }
                        />
                    )}
                </section>

                {/* Right column: agent requests, /view/json, Notifications, Gated Errors, Audit */}
                <section className="panel">
                    <RequestsPanel pending={pending} onDecided={refreshAll} onError={setBannerError} />

                    <h2>Trusted Path: /view/json (0 bytes to LLM)</h2>
                    {viewJson.length === 0 ? (
                        <p className="muted">
                            No <code>view_only</code> tool emissions yet.
                        </p>
                    ) : (
                        viewJson.slice(0, 5).map((entry) => (
                            <div key={entry.id} className="view-json-card">
                                <div className="muted">
                                    <code>{entry.capability_id}</code> · {entry.purpose}
                                </div>
                                <pre className="code-box">
                                    {JSON.stringify(entry.signal.value, null, 2)}
                                </pre>
                            </div>
                        ))
                    )}

                    <h2>Local Notifications &amp; Gated Error Console</h2>
                    {notifications.length > 0 && (
                        <ul className="notif-list">
                            {notifications.slice(0, 8).map((n, i) => (
                                <li key={`${n.at}-${i}`}>
                                    <span className="badge badge-warn">{n.level}</span>{" "}
                                    <code>{n.app_id}</code>: {n.message}
                                </li>
                            ))}
                        </ul>
                    )}
                    {selectedStatus && selectedStatus.gated_errors.length > 0 && (
                        <div className="gated-errors">
                            <strong>Gated Runtime Errors (Trusted Shell Only):</strong>
                            <pre className="code-box">
                                {selectedStatus.gated_errors
                                    .map((e) => `[${e.source}] ${e.message}`)
                                    .join("\n")}
                            </pre>
                        </div>
                    )}

                    <h2>Audit Trail ({audit.length})</h2>
                    <ul className="audit-list">
                        {audit.slice(0, 8).map((r) => (
                            <li key={r.id}>
                                <span className="badge badge-neutral">{r.outcome}</span>{" "}
                                <code>{r.action}</code> ({r.actor}:{r.actor_id})
                            </li>
                        ))}
                    </ul>
                </section>
            </main>

            <ConfirmationModal pending={pendingConfirm} />
        </div>
    );
}
