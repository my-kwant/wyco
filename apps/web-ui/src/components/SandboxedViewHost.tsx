import { useEffect, useRef } from "react";
import type {
    CapabilityDescriptor,
    ClientFrame,
    ConfirmationMode,
    DaemonFrame,
} from "@wyco/core";
import { DAEMON_URL, invokeAppOnce, invokeAppStream } from "../api.js";

/**
 * Strict-CSP iframe bootstrap document.
 * - sandbox="allow-scripts" (opaque null origin; NO allow-same-origin/allow-popups/allow-top-navigation)
 * - The shell page's own `frame-src 'none'` stops the view navigating its frame to a URL.
 * - CSP default-src 'none' blocks fetch, WebSocket, <img>, <link>, CSS url(), and <form> egress.
 * - Dedicated MessageChannel port transferred from Trusted Shell gives unforgeable app_id attribution.
 */
const STRICT_CSP_SRCDOC = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy"
        content="default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; img-src data: blob:; form-action 'none';" />
</head>
<body style="margin:0;padding:0;background:#0f172a;">
  <div id="root"></div>
  <script>
    window.addEventListener("message", function init(ev) {
      if (ev.data && ev.data.type === "wyco:init" && ev.ports && ev.ports[0]) {
        window.removeEventListener("message", init);
        globalThis.__wycoPort = ev.ports[0];
        globalThis.__wycoProps = ev.data.props ?? {};
        const blob = new Blob([ev.data.bundle], { type: "text/javascript" });
        const script = document.createElement("script");
        script.type = "module";
        script.src = URL.createObjectURL(blob);
        document.body.appendChild(script);
      }
    });
  </script>
</body>
</html>`;

export interface SandboxedViewHostProps {
    appId: string;
    bundleCode: string;
    viewProps?: Record<string, unknown>;
    capabilities: ReadonlyMap<string, CapabilityDescriptor>;
    onRequestConfirmation: (
        appId: string,
        capabilityId: string,
        input: unknown,
        required: ConfirmationMode,
        requestId: string,
    ) => Promise<boolean>;
    onIframeNotify?: (level: string, message: string) => void;
}

export function SandboxedViewHost({
    appId,
    bundleCode,
    viewProps,
    capabilities,
    onRequestConfirmation,
    onIframeNotify,
}: SandboxedViewHostProps) {
    const iframeRef = useRef<HTMLIFrameElement | null>(null);
    const capabilitiesRef = useRef(capabilities);
    const viewPropsRef = useRef(viewProps);
    const onRequestConfirmationRef = useRef(onRequestConfirmation);
    const onIframeNotifyRef = useRef(onIframeNotify);

    capabilitiesRef.current = capabilities;
    viewPropsRef.current = viewProps;
    onRequestConfirmationRef.current = onRequestConfirmation;
    onIframeNotifyRef.current = onIframeNotify;

    useEffect(() => {
        const iframe = iframeRef.current;
        if (!iframe) return;

        const channel = new MessageChannel();
        const port = channel.port1;
        const activeAborts = new Map<string, AbortController>();
        const activeEventSources = new Map<string, EventSource>();

        const send = (frame: DaemonFrame) => {
            port.postMessage(frame);
        };

        const handleInvoke = async (
            reqId: string,
            capabilityId: string,
            input: unknown,
            confirmationId?: string,
        ) => {
            const cap = capabilitiesRef.current.get(capabilityId);
            if (cap?.shape === "stream") {
                const abort = new AbortController();
                activeAborts.set(reqId, abort);
                await invokeAppStream(
                    {
                        app_id: appId,
                        component: "view",
                        capability_id: capabilityId,
                        input,
                        confirmation_id: confirmationId,
                    },
                    {
                        onData: (signal) => send({ type: "data", req_id: reqId, signal }),
                        onComplete: () => {
                            activeAborts.delete(reqId);
                            send({ type: "complete", req_id: reqId });
                        },
                        onError: (code, message) => {
                            activeAborts.delete(reqId);
                            send({ type: "error", req_id: reqId, code, message });
                        },
                        onAwaitingApproval: async (required, requestId) => {
                            activeAborts.delete(reqId);
                            send({ type: "status", req_id: reqId, status: "awaiting_approval" });
                            const ok = await onRequestConfirmationRef.current(
                                appId,
                                capabilityId,
                                input,
                                required,
                                requestId,
                            );
                            if (!ok) {
                                send({
                                    type: "error",
                                    req_id: reqId,
                                    code: "USER_DENIED",
                                    message: "User denied confirmation in Trusted Shell",
                                });
                                return;
                            }
                            await handleInvoke(reqId, capabilityId, input, requestId);
                        },
                    },
                    abort.signal,
                );
                return;
            }

            const { body } = await invokeAppOnce({
                app_id: appId,
                component: "view",
                capability_id: capabilityId,
                input,
                confirmation_id: confirmationId,
            });

            if (body.status === "ok" && body.signal) {
                send({ type: "data", req_id: reqId, signal: body.signal });
                send({ type: "complete", req_id: reqId });
            } else if (
                body.status === "awaiting_approval" &&
                body.required_confirmation &&
                body.request_id
            ) {
                send({ type: "status", req_id: reqId, status: "awaiting_approval" });
                const approved = await onRequestConfirmationRef.current(
                    appId,
                    capabilityId,
                    input,
                    body.required_confirmation,
                    body.request_id,
                );
                if (!approved) {
                    send({
                        type: "error",
                        req_id: reqId,
                        code: "USER_DENIED",
                        message: "User denied confirmation in Trusted Shell",
                    });
                    return;
                }
                await handleInvoke(reqId, capabilityId, input, body.request_id);
            } else {
                send({
                    type: "error",
                    req_id: reqId,
                    code: body.code ?? "INVOKE_ERROR",
                    message: body.message ?? "Capability invocation failed",
                });
            }
        };

        port.onmessage = (ev: MessageEvent<ClientFrame>) => {
            const frame = ev.data;
            if (!frame || typeof frame !== "object") return;

            if (frame.type === "invoke") {
                void handleInvoke(frame.req_id, frame.capability_id, frame.input);
            } else if (frame.type === "subscribe_stream") {
                const es = new EventSource(
                    `${DAEMON_URL}/apps/${encodeURIComponent(appId)}/streams/${encodeURIComponent(frame.stream_id)}/sse`,
                );
                activeEventSources.set(frame.req_id, es);
                es.addEventListener("data", (msgEvent) => {
                    const signal = JSON.parse((msgEvent as MessageEvent<string>).data);
                    send({ type: "data", req_id: frame.req_id, signal });
                });
                es.onerror = () => {
                    // EventSource auto-reconnects; Trusted Shell remains in control
                };
            } else if (frame.type === "cancel") {
                activeAborts.get(frame.req_id)?.abort();
                activeAborts.delete(frame.req_id);
                activeEventSources.get(frame.req_id)?.close();
                activeEventSources.delete(frame.req_id);
            } else if (frame.type === "notify") {
                onIframeNotifyRef.current?.(frame.level, frame.message);
            }
        };

        const onLoad = () => {
            iframe.contentWindow?.postMessage(
                { type: "wyco:init", bundle: bundleCode, props: viewPropsRef.current ?? {} },
                "*",
                [channel.port2],
            );
        };

        iframe.addEventListener("load", onLoad, { once: true });
        iframe.srcdoc = STRICT_CSP_SRCDOC;

        return () => {
            iframe.removeEventListener("load", onLoad);
            for (const ctrl of activeAborts.values()) ctrl.abort();
            for (const es of activeEventSources.values()) es.close();
            port.close();
        };
    }, [appId, bundleCode]);

    // Live-update agent-authored props inside the running iframe without reloading
    useEffect(() => {
        if (viewProps === undefined) return;
        iframeRef.current?.contentWindow?.postMessage({ type: "wyco:props", props: viewProps }, "*");
    }, [viewProps]);

    return (
        <div className="iframe-shell">
            <div className="iframe-chrome">
                <span className="badge badge-ok">sandbox=&quot;allow-scripts&quot;</span>
                <span className="badge badge-ok">CSP: default-src &apos;none&apos;</span>
                <span className="badge badge-neutral">MessageChannel → {appId}</span>
            </div>
            <iframe
                ref={iframeRef}
                title={`wyco sandboxed view: ${appId}`}
                sandbox="allow-scripts"
                className="sandboxed-iframe"
            />
        </div>
    );
}
