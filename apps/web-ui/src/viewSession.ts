export interface SessionRequests {
    open: (appId: string, viewKey: string) => Promise<string>;
    close: (sessionId: string) => Promise<void>;
}

/**
 * What an open view makes its calls as. The daemon only issues a session for the version in use, so
 * a view that was replaced cannot get another. One that is still in use can, for example after the
 * daemon restarted.
 */
export class ViewSession {
    private readonly open: () => Promise<string>;
    private readonly requests: SessionRequests;
    private opening: Promise<string> | null = null;
    private openId: string | null = null;
    private closed = false;

    constructor(appId: string, viewKey: string, requests: SessionRequests) {
        this.open = () => requests.open(appId, viewKey);
        this.requests = requests;
    }

    /** Opened by the first call that needs it. */
    id(): Promise<string> {
        if (this.closed) {
            return Promise.reject(new Error("This view was closed"));
        }
        this.opening ??= this.start();
        return this.opening;
    }

    /** Replaces a session that ended. Calls that ended together share the new one. */
    renew(endedId: string): Promise<string> {
        if (this.openId === endedId) {
            this.openId = null;
            this.opening = null;
        }
        return this.id();
    }

    close(): void {
        this.closed = true;
        this.opening?.then((id) => this.requests.close(id)).catch(() => {});
    }

    private async start(): Promise<string> {
        try {
            const id = await this.open();
            this.openId = id;
            return id;
        } catch (err) {
            // Let the next call try again
            this.opening = null;
            throw err;
        }
    }
}
