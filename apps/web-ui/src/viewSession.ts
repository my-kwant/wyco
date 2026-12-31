export interface SessionRequests {
    /** Null if the daemon refuses, because this is not the version in use. */
    open: (unitId: string, viewKey: string) => Promise<string | null>;
    close: (sessionId: string) => Promise<void>;
}

/**
 * What an open view makes its calls as. The daemon only issues a session for the version in use, so
 * a view that was replaced cannot get another. One that is still in use can, for example after the
 * daemon restarted.
 */
export class ViewSession {
    private readonly open: () => Promise<string | null>;
    private readonly requests: SessionRequests;
    private opening: Promise<string | null> | null = null;
    private openId: string | null = null;
    private closed = false;

    constructor(unitId: string, viewKey: string, requests: SessionRequests) {
        this.open = () => requests.open(unitId, viewKey);
        this.requests = requests;
    }

    /** Opened by the first call that needs it. Null if the daemon refuses, until it is asked again. */
    id(): Promise<string | null> {
        if (this.closed) {
            return Promise.reject(new Error("This view was closed"));
        }
        this.opening ??= this.start();
        return this.opening;
    }

    /** Lets the next call open another session. Calls that ended together share it. */
    forget(endedId: string): void {
        if (this.openId === endedId) {
            this.openId = null;
            this.opening = null;
        }
    }

    /** If the whole page goes away, wyco ends the session by itself. */
    close(): void {
        this.closed = true;
        this.opening
            ?.then((id) => (id === null ? undefined : this.requests.close(id)))
            .catch(() => {});
    }

    private async start(): Promise<string | null> {
        try {
            this.openId = await this.open();
            return this.openId;
        } finally {
            if (this.openId === null) {
                // Let the next call try again
                this.opening = null;
            }
        }
    }
}
