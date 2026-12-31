import type { Signal } from "@wyco/core";
import type { StreamEvent } from "@wyco/core/shell";
import type { CallResult, CapabilityCall, SendCall } from "./viewCalls.js";

const RETRY_MS = 3000;

type Handlers = Record<string, (data: never) => void>;

/** A stream that a view follows. */
interface Followed {
    onData: (signal: Signal<unknown>) => void;
    end: (result: CallResult) => void;
    cutOff: (err: Error) => void;
}

/**
 * The one connection over which wyco sends this page anything by itself: that something changed, and the
 * values of every stream that its views follow. A browser allows only six at a time, over all its tabs, so
 * one for each stream would soon leave none for the calls. When this one is gone, wyco ends all that the
 * views had.
 */
export class PageConnection {
    /** By which wyco knows that it is the same page, if it has to connect again. */
    private readonly id = crypto.randomUUID();
    private readonly origin: string;
    private isOpen = false;
    /** Those that wait until it is open. */
    private waiting: Array<{ resolve: (id: string) => void; reject: (err: Error) => void }> = [];
    private readonly streams = new Map<string, Followed>();

    constructor(origin: string) {
        this.origin = origin;
    }

    /**
     * Connects, and stays connected until the returned function is called. `onOpen` also runs whenever it had
     * to connect again. `handlers` has one for each kind of event.
     */
    start(onOpen: () => void, handlers: Handlers): () => void {
        const all = { ...handlers, stream: (event: StreamEvent) => this.receive(event) } as Handlers;
        let source: EventSource;
        let retry: ReturnType<typeof setTimeout> | undefined;
        const connect = () => {
            source = new EventSource(`${this.origin}/events/sse?page=${this.id}`);
            for (const [name, handle] of Object.entries(all)) {
                source.addEventListener(name, ({ data }: MessageEvent<string>) => handle(JSON.parse(data) as never));
            }
            source.addEventListener("open", () => {
                this.opened();
                onOpen();
            });
            source.addEventListener("error", () => {
                this.lost();
                // The browser only tries again by itself if there was no answer at all
                if (source.readyState === source.CLOSED) {
                    retry = setTimeout(connect, RETRY_MS);
                }
            });
        };
        connect();
        return () => {
            clearTimeout(retry);
            source.close();
            this.lost();
        };
    }

    /** The ID of this page, once it is connected. Rejects if the next attempt fails. */
    pageId(): Promise<string> {
        if (this.isOpen) {
            return Promise.resolve(this.id);
        }
        return new Promise((resolve, reject) => this.waiting.push({ resolve, reject }));
    }

    /** Starts a stream for a view, and passes on its values. Rejects if the connection is lost before it ended. */
    readonly invokeStream: SendCall<CapabilityCall> = async (params, onData, abort) => {
        abort.throwIfAborted();
        const id = crypto.randomUUID();
        const ended = new Promise<CallResult>((end, cutOff) => {
            this.streams.set(id, { onData, end, cutOff });
            abort.addEventListener("abort", () => cutOff(new Error("The view gave up on it")), { once: true });
        });
        const asked = fetch(`${this.origin}/invoke/unit/stream`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ...params, stream_id: id }),
        });
        // Only says whether it started
        const answered = asked
            .then((res) => res.json() as Promise<CallResult>)
            .then((result) => (result.status === "ok" ? ended : result));
        try {
            return await Promise.race([ended, answered]);
        } catch (err) {
            // Not before wyco knows the stream
            const stop = () => fetch(`${this.origin}/invoke/unit/stream/${id}`, { method: "DELETE" });
            asked.then(stop).catch(() => {});
            throw err;
        } finally {
            this.streams.delete(id);
        }
    };

    private receive(event: StreamEvent): void {
        const stream = this.streams.get(event.stream_id);
        if ("signal" in event) {
            stream?.onData(event.signal);
        } else {
            this.streams.delete(event.stream_id);
            stream?.end({ ...event.end, wasOpen: true });
        }
    }

    private opened(): void {
        // wyco knows nothing of those from before
        this.cutOffStreams();
        this.isOpen = true;
        this.waiting.splice(0).forEach(({ resolve }) => resolve(this.id));
    }

    private lost(): void {
        this.isOpen = false;
        this.cutOffStreams();
        this.waiting.splice(0).forEach(({ reject }) => reject(new Error("wyco can't be reached")));
    }

    private cutOffStreams(): void {
        const streams = [...this.streams.values()];
        this.streams.clear();
        streams.forEach(({ cutOff }) => cutOff(new Error("The stream was cut off")));
    }
}

export const pageConnection = new PageConnection(window.location.origin);
