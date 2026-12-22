import { useCallback, useEffect, useMemo, useState } from "react";
import type {
    BoundaryAttestation,
    CapabilityDescriptor,
    ConfirmationMode,
    DecisionRecord,
    ExposureState,
} from "@wyco/core";
import {
    DAEMON_URL,
    approveApp,
    declassifyExposureSource,
    fetchAppStatus,
    fetchApps,
    fetchAudit,
    fetchCatalogue,
    fetchExposure,
    fetchViewBundle,
    fetchViewJson,
    planApp,
    resetExposureSession,
    startApp,
    stopApp,
    submitAppSource,
    type AppStatusDetail,
    type AppSummary,
    type ViewJsonEntry,
    type WatcherNotification,
} from "./api.js";
import {
    ConfirmationModal,
    type PendingConfirmation,
} from "./components/ConfirmationModal.js";
import { SandboxedViewHost } from "./components/SandboxedViewHost.js";
import {
    NAS_DEMO_MANIFEST,
    NAS_DEMO_VIEW_SOURCE,
    NAS_DEMO_WATCHER_SOURCE,
} from "./nasDemoSeed.js";

const DEFAULT_SESSION_ID = "sess_mcp_default";

export default function App() {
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
    const [exposure, setExposure] = useState<ExposureState | null>(null);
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
            const [cat, appList, exp, vj, records] = await Promise.all([
                fetchCatalogue(),
                fetchApps(),
                fetchExposure(DEFAULT_SESSION_ID),
                fetchViewJson(),
                fetchAudit(),
            ]);
            setCapabilities(cat.capabilities);
            setAttestation(cat.attestation);
            setApps(appList);
            setExposure(exp);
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
            setBannerError(
                `Cannot reach wyco daemon at ${DAEMON_URL}: ${err instanceof Error ? err.message : String(err)}`,
            );
        }
    }, [selectedAppId]);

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
        ): Promise<boolean> =>
            new Promise((resolve) => {
                setPendingConfirm({
                    appId,
                    capabilityId,
                    input,
                    required,
                    resolve: (approved) => {
                        setPendingConfirm(null);
                        resolve(approved);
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

    const handleApprove = async (appId: string) => {
        await approveApp(appId);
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

    const handleDeclassify = async (sourceId: string) => {
        try {
            const next = await declassifyExposureSource(DEFAULT_SESSION_ID, sourceId);
            setExposure(next);
            await refreshAll();
        } catch (err) {
            setBannerError(err instanceof Error ? err.message : String(err));
        }
    };

    const handleResetSession = async () => {
        const next = await resetExposureSession(DEFAULT_SESSION_ID);
        setExposure(next);
        await refreshAll();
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

                                <div className="app-actions">
                                    {(!app.frozen || app.requires_reapproval) && (
                                        <button
                                            className="btn btn-primary"
                                            onClick={() => void handleApprove(app.id)}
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

                {/* Right column: 2-bit DIFC, /view/json, Notifications, Gated Errors, Audit */}
                <section className="panel">
                    <h2>2-Bit DIFC Session Exposure</h2>
                    {exposure && (
                        <div className="exposure-box">
                            <div className="exposure-flags">
                                <span
                                    className={`badge ${exposure.has_private_data ? "badge-warn" : "badge-ok"}`}
                                >
                                    has_private_data: {String(exposure.has_private_data)}
                                </span>
                                <span
                                    className={`badge ${exposure.has_untrusted_input ? "badge-danger" : "badge-ok"}`}
                                >
                                    has_untrusted_input: {String(exposure.has_untrusted_input)}
                                </span>
                                <button
                                    className="btn btn-secondary btn-sm"
                                    onClick={() => void handleResetSession()}
                                >
                                    Reset Session
                                </button>
                            </div>
                            {exposure.sources.length === 0 ? (
                                <p className="muted">Clean session — no agent-channel reads yet.</p>
                            ) : (
                                <ul className="source-list">
                                    {exposure.sources.map((s) => (
                                        <li key={s.source_id}>
                                            <div>
                                                <strong>{s.capability_id}</strong> ({s.disclosure_tier_id}){" "}
                                                <span className={`tag tag-${s.label}`}>{s.label}</span>
                                                <div className="muted">{s.preview}</div>
                                            </div>
                                            {s.label === "sensitive" ? (
                                                s.declassified ? (
                                                    <span className="badge badge-neutral">
                                                        Declassified
                                                    </span>
                                                ) : (
                                                    <button
                                                        className="btn btn-secondary btn-sm"
                                                        onClick={() =>
                                                            void handleDeclassify(s.source_id)
                                                        }
                                                    >
                                                        Declassify
                                                    </button>
                                                )
                                            ) : (
                                                <span
                                                    className="badge badge-danger"
                                                    title="Humans cannot reliably audit text for hidden prompt injections"
                                                >
                                                    Locked (untrusted)
                                                </span>
                                            )}
                                        </li>
                                    ))}
                                </ul>
                            )}
                        </div>
                    )}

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
