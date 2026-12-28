import { useEffect, useRef } from "react";
import type {
    CapabilityDescriptor,
    ClientFrame,
    ConfirmationMode,
    DaemonFrame,
} from "@wyco/core";
import {
    closeViewSession,
    invokeAppOnce,
    invokeAppStream,
    openViewSession,
    SESSION_ENDED,
    streamUrl,
} from "../api.js";
import { ViewFocus } from "../viewFocus.js";
import { ViewSession } from "../viewSession.js";
import { VIEW_SRCDOC } from "@wyco/core/view";

const viewFocus = new ViewFocus(window);

export interface SandboxedViewHostProps {
    appId: string;
    title: string;
    bundleCode: string;
    /** The view starts again when this changes, even if its code is the same. Its calls name it. */
    bundleKey: string;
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
        const focusChannel = new MessageChannel();
        viewFocus.watch(iframe, focusChannel.port1);
        const activeAborts = new Map<string, AbortController>();
        const activeEventSources = new Map<string, EventSource>();
        const session = new ViewSession(appId, bundleKey, {
            open: openViewSession,
            close: closeViewSession,
        });
        /** Requests the view gave up on, which may have been waiting for a session. */
        const cancelled = new Set<string>();
        let isClosed = false;

        const send = (frame: DaemonFrame) => {
            port.postMessage(frame);
        };

        /** False if the view was replaced, or closed. */
        const renewSession = (endedId: string) =>
            session.renew(endedId).then(
                () => !isClosed,
                () => false,
            );

        const sendEnded = (reqId: string) => {
            send({
                type: "error",
                req_id: reqId,
                code: SESSION_ENDED,
                message: "This app was updated. Reload it to continue.",
            });
        };

        const handleInvoke = async (
            reqId: string,
            capabilityId: string,
            input: unknown,
            confirmationId?: string,
            isRetry = false,
        ): Promise<void> => {
            const sessionId = await session.id();
            if (isClosed) {
                return;
            }

            if (cancelled.has(reqId)) {
                return;
            }
            const abort = new AbortController();
            activeAborts.set(reqId, abort);

            const cap = capabilitiesRef.current.get(capabilityId);
            if (cap?.shape === "stream") {
                let hasData = false;
                await invokeAppStream(
                    {
                        session_id: sessionId,
                        capability_id: capabilityId,
                        input,
                        confirmation_id: confirmationId,
                    },
                    {
                        onData: (signal) => {
                            hasData = true;
                            send({ type: "data", req_id: reqId, signal });
                        },
                        onComplete: () => {
                            activeAborts.delete(reqId);
                            send({ type: "complete", req_id: reqId });
                        },
                        onError: async (code, message) => {
                            activeAborts.delete(reqId);
                            if (code !== SESSION_ENDED) {
                                send({ type: "error", req_id: reqId, code, message });
                                return;
                            }

                            const isRenewed = !isRetry && (await renewSession(sessionId));
                            if (abort.signal.aborted) {
                                return;
                            }
                            if (isRenewed) {
                                await invoke(reqId, capabilityId, input, undefined, true);
                            } else if (!hasData) {
                                sendEnded(reqId);
                            }
                            // Otherwise the last value stays on screen, and the tile offers to reload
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
                            await invoke(reqId, capabilityId, input, requestId);
                        },
                    },
                    abort.signal,
                );
                return;
            }

            const { body } = await invokeAppOnce(
                {
                    session_id: sessionId,
                    capability_id: capabilityId,
                    input,
                    confirmation_id: confirmationId,
                },
                abort.signal,
            ).finally(() => activeAborts.delete(reqId));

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
                await invoke(reqId, capabilityId, input, body.request_id);
            } else if (body.code === SESSION_ENDED) {
                // It did not run, so it is safe to send again
                if (!isRetry && (await renewSession(sessionId))) {
                    await invoke(reqId, capabilityId, input, undefined, true);
                } else {
                    sendEnded(reqId);
                }
            } else {
                send({
                    type: "error",
                    req_id: reqId,
                    code: body.code ?? "INVOKE_ERROR",
                    message: body.message ?? "Capability invocation failed",
                });
            }
        };

        /** Answers the view whatever goes wrong, so that it never waits for nothing. */
        const invoke: typeof handleInvoke = async (reqId, ...rest) => {
            try {
                await handleInvoke(reqId, ...rest);
            } catch {
                sendEnded(reqId);
            }
        };

        /** Follows the app's program. The browser reconnects by itself, but not once it is refused. */
        const follow = async (reqId: string, streamId: string, endedId?: string): Promise<void> => {
            const sessionId = await (endedId ? session.renew(endedId) : session.id());
            if (isClosed || cancelled.has(reqId)) {
                return;
            }

            const es = new EventSource(streamUrl(sessionId, streamId));
            let wasOpen = false;
            activeEventSources.set(reqId, es);
            es.addEventListener("open", () => {
                wasOpen = true;
            });
            es.addEventListener("data", (msgEvent) => {
                const signal = JSON.parse((msgEvent as MessageEvent<string>).data);
                send({ type: "data", req_id: reqId, signal });
            });
            es.addEventListener("error", () => {
                if (es.readyState !== EventSource.CLOSED) {
                    return;
                }
                activeEventSources.delete(reqId);
                if (wasOpen) {
                    follow(reqId, streamId, sessionId).catch(() => {});
                }
            });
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
                void invoke(frame.req_id, frame.capability_id, frame.input);
            } else if (frame.type === "subscribe_stream") {
                follow(frame.req_id, frame.stream_id).catch(() => sendEnded(frame.req_id));
            } else if (frame.type === "cancel") {
                cancelled.add(frame.req_id);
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
                [channel.port2, focusChannel.port2],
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
            isClosed = true;
            session.close();
            port.close();
            focusChannel.port1.close();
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
            allow="focus-without-user-activation 'none'"
            className="view-frame"
        />
    );
}
