import { useEffect, useRef } from "react";
import type {
    CapabilityDescriptor,
    ClientFrame,
    ConfirmationMode,
    DaemonFrame,
} from "@wyco/core";
import { DAEMON_URL, invokeAppOnce, invokeAppStream } from "../api.js";
import { VIEW_SRCDOC } from "@wyco/core/view";

export interface SandboxedViewHostProps {
    appId: string;
    title: string;
    bundleCode: string;
    /** The view starts again when this changes, even if its code is the same. */
    bundleKey: string | null;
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
    /** Natural height of the view's content, as the view reports it. Untrusted. */
    onContentHeight?: (height: number) => void;
    /** The user entered something. Reported by the view's frame, so it is only a hint. */
    onInput?: () => void;
}

export function SandboxedViewHost({
    appId,
    title,
    bundleCode,
    bundleKey,
    viewProps,
    capabilities,
    onRequestConfirmation,
    onIframeNotify,
    onContentHeight,
    onInput,
}: SandboxedViewHostProps) {
    const iframeRef = useRef<HTMLIFrameElement | null>(null);
    const capabilitiesRef = useRef(capabilities);
    const viewPropsRef = useRef(viewProps);
    const onRequestConfirmationRef = useRef(onRequestConfirmation);
    const onIframeNotifyRef = useRef(onIframeNotify);
    const onContentHeightRef = useRef(onContentHeight);
    const onInputRef = useRef(onInput);

    capabilitiesRef.current = capabilities;
    viewPropsRef.current = viewProps;
    onRequestConfirmationRef.current = onRequestConfirmation;
    onIframeNotifyRef.current = onIframeNotify;
    onContentHeightRef.current = onContentHeight;
    onInputRef.current = onInput;

    useEffect(() => {
        const iframe = iframeRef.current;
        if (!iframe) {
            return;
        }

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

        type HostFrame = { type: "wyco:size"; height: unknown } | { type: "wyco:input" };
        port.onmessage = (ev: MessageEvent<ClientFrame | HostFrame>) => {
            const frame = ev.data;
            if (!frame || typeof frame !== "object") {
                return;
            }

            if (frame.type === "wyco:size") {
                if (typeof frame.height === "number" && Number.isFinite(frame.height)) {
                    onContentHeightRef.current?.(frame.height);
                }
            } else if (frame.type === "wyco:input") {
                onInputRef.current?.();
            } else if (frame.type === "invoke") {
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
        iframe.srcdoc = VIEW_SRCDOC;

        return () => {
            iframe.removeEventListener("load", onLoad);
            for (const ctrl of activeAborts.values()) {
                ctrl.abort();
            }
            for (const es of activeEventSources.values()) {
                es.close();
            }
            port.close();
        };
    }, [appId, bundleCode, bundleKey]);

    // Live-update agent-authored props inside the running iframe without reloading
    useEffect(() => {
        if (viewProps === undefined) {
            return;
        }
        iframeRef.current?.contentWindow?.postMessage({ type: "wyco:props", props: viewProps }, "*");
    }, [viewProps]);

    return (
        <iframe
            ref={iframeRef}
            title={title}
            sandbox="allow-scripts"
            className="view-frame"
        />
    );
}
