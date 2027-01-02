import { useEffect, useRef } from "react";
import type { CapabilityDescriptor, ClientFrame, ConfirmationMode, Look } from "@wyco/core";
import { closeViewSession, invokeOnce, openViewSession, reportPress } from "../api.js";
import { pageConnection } from "../pageConnection.js";
import { ViewCalls } from "../viewCalls.js";
import { ViewFocus } from "../viewFocus.js";
import { ViewPresses } from "../viewPresses.js";
import { ViewSession } from "../viewSession.js";
import { viewDocument } from "@wyco/core/view";

const viewFocus = new ViewFocus(window);

export interface SandboxedViewHostProps {
    unitId: string;
    title: string;
    bundleCode: string;
    /** The view starts again when this changes, even if its code is the same. Its calls name it. */
    bundleKey: string;
    look?: Look;
    viewProps?: Record<string, unknown>;
    capabilities: ReadonlyMap<string, CapabilityDescriptor>;
    onRequestConfirmation: (
        unitId: string,
        capabilityId: string,
        input: unknown,
        required: ConfirmationMode,
        requestId: string,
    ) => Promise<boolean>;
    /** Natural height of the view's content, as the view reports it. Untrusted. */
    onContentHeight?: (height: number) => void;
    /** The user entered something. Reported by the view's frame, so it is only a hint. */
    onInput?: () => void;
}

export function SandboxedViewHost({
    unitId,
    title,
    bundleCode,
    bundleKey,
    look,
    viewProps,
    capabilities,
    onRequestConfirmation,
    onContentHeight,
    onInput,
}: SandboxedViewHostProps) {
    // A string, because the manifest is a new object after each refresh
    const page = viewDocument(look);
    const iframeRef = useRef<HTMLIFrameElement | null>(null);
    const capabilitiesRef = useRef(capabilities);
    const viewPropsRef = useRef(viewProps);
    const onRequestConfirmationRef = useRef(onRequestConfirmation);
    const onContentHeightRef = useRef(onContentHeight);
    const onInputRef = useRef(onInput);

    capabilitiesRef.current = capabilities;
    viewPropsRef.current = viewProps;
    onRequestConfirmationRef.current = onRequestConfirmation;
    onContentHeightRef.current = onContentHeight;
    onInputRef.current = onInput;

    useEffect(() => {
        const iframe = iframeRef.current;
        if (!iframe) {
            return;
        }

        const channel = new MessageChannel();
        const port = channel.port1;
        // What the user does in the view, reported by the view's own page
        const userChannel = new MessageChannel();
        const presses = new ViewPresses(userChannel.port1);
        viewFocus.watch(iframe, userChannel.port1);
        const session = new ViewSession(unitId, bundleKey, {
            open: async (id, key) => openViewSession(id, key, await pageConnection.pageId()),
            close: closeViewSession,
        });
        const calls = new ViewCalls({
            session,
            presses,
            once: invokeOnce,
            stream: pageConnection.invokeStream,
            capabilityOf: (id) => capabilitiesRef.current.get(id),
            confirm: (...question) => onRequestConfirmationRef.current(unitId, ...question),
            send: (frame) => port.postMessage(frame),
            reportPress,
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
            } else if (frame.type === "cancel") {
                calls.cancel(frame.req_id);
            }
        };

        const onLoad = () => {
            iframe.contentWindow?.postMessage(
                { type: "wyco:init", bundle: bundleCode, props: viewPropsRef.current ?? {} },
                "*",
                [channel.port2, userChannel.port2],
            );
        };

        iframe.addEventListener("load", onLoad, { once: true });
        iframe.srcdoc = page;

        return () => {
            iframe.removeEventListener("load", onLoad);
            calls.close();
            port.close();
            userChannel.port1.close();
        };
    }, [unitId, bundleCode, bundleKey, page]);

    // Live-update the input inside the running iframe without reloading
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
