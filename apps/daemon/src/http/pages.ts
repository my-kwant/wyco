import type { StreamEvent } from "@wyco/core/shell";
import { Subscription, type Observable } from "rxjs";

type Send = (event: string, data: object) => void;
/** What wyco sends about a stream, without saying which one. */
type Sent<Event = StreamEvent> = Event extends StreamEvent ? Omit<Event, "stream_id"> : never;

/**
 * One open page of the shell. Whatever wyco sends it by itself goes over a single connection, because a
 * browser allows only six at a time, over all its tabs. Once that one is gone, so are the views of the page,
 * and they can't keep anything from others, such as the light.
 */
export class Page {
    /** What ends with the connection. */
    readonly open = new Subscription();
    /** The sessions of its views. */
    private readonly sessions = new Set<string>();
    /** What its views follow, by the ID that the page gave it. It ends with the session, if not before. */
    private readonly streams = new Map<string, Subscription>();

    constructor(
        readonly send: Send,
        private readonly endSession: (sessionId: string) => void,
    ) {
        this.open.add(() => this.sessions.forEach(endSession));
    }

    /** Whether this is the session of one of its views, or was. */
    has(sessionId: string): boolean {
        return this.sessions.has(sessionId);
    }

    openView(sessionId: string): void {
        this.sessions.add(sessionId);
    }

    closeView(sessionId: string): void {
        this.sessions.delete(sessionId);
        this.endSession(sessionId);
    }

    follow(streamId: string, events$: Observable<Sent>): void {
        const stream = new Subscription(() => this.streams.delete(streamId));
        this.streams.set(streamId, stream);
        stream.add(
            events$.subscribe({
                next: (event) => this.send("stream", { stream_id: streamId, ...event }),
                complete: () => stream.unsubscribe(),
            }),
        );
    }

    unfollow(streamId: string): void {
        this.streams.get(streamId)?.unsubscribe();
    }

    close(): void {
        this.open.unsubscribe();
    }
}

/** The open pages of the shell, by the ID that each has given itself. */
export class OpenPages {
    private readonly pages = new Map<string, Page>();

    /** `endSession` ends that of a view. */
    constructor(private readonly endSession: (sessionId: string) => void) {}

    /** A page that connects again has lost its connection from before, also if wyco didn't notice. */
    connect(id: string, send: Send): Page {
        this.pages.get(id)?.close();
        const page = new Page(send, this.endSession);
        this.pages.set(id, page);
        page.open.add(() => this.pages.delete(id));
        return page;
    }

    find(id: string): Page | undefined {
        return this.pages.get(id);
    }

    /** A view gave up on this stream. */
    unfollow(streamId: string): void {
        this.pages.forEach((page) => page.unfollow(streamId));
    }

    /** The page whose view has this session. */
    ofSession(sessionId: string): Page | undefined {
        return [...this.pages.values()].find((page) => page.has(sessionId));
    }
}
