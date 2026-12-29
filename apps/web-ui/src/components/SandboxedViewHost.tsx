import { useEffect, useRef } from "react";
import type { CapabilityDescriptor, ClientFrame, ConfirmationMode } from "@wyco/core";
import {
    closeViewSession,
    followProgram,
    invokeAppOnce,
    invokeAppStream,
    openViewSession,
} from "../api.js";
import { ViewCalls } from "../viewCalls.js";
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
        const calls = new ViewCalls({
            session: new ViewSession(appId, bundleKey, {
                open: openViewSession,
                close: closeViewSession,
            }),
            once: invokeAppOnce,
            stream: invokeAppStream,
            follow: followProgram,
            capabilityOf: (id) => capabilitiesRef.current.get(id),
            confirm: (...question) => onRequestConfirmationRef.current(appId, ...question),
            send: (frame) => port.postMessage(frame),
        });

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
                void calls.invoke(frame.req_id, frame.capability_id, frame.input);
            } else if (frame.type === "subscribe_stream") {
                void calls.follow(frame.req_id, frame.stream_id);
            } else if (frame.type === "cancel") {
                calls.cancel(frame.req_id);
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
            calls.close();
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
