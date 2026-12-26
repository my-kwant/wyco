import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ViewSession } from "../src/viewSession.ts";

function setup() {
    const opened: string[] = [];
    const closed: string[] = [];
    const server = { refuses: false };
    const session = new ViewSession("app", "key", {
        open: async (appId, viewKey) => {
            if (server.refuses) {
                throw new Error("outdated");
            }
            opened.push(`${appId} ${viewKey}`);
            return `ses_${opened.length}`;
        },
        close: async (id) => {
            closed.push(id);
        },
    });
    return { opened, closed, server, session };
}

describe("View sessions (M7)", () => {
    it("opens one session for all calls, naming the version that was loaded", async () => {
        const { opened, session } = setup();
        assert.deepEqual(opened, []);
        assert.deepEqual(await Promise.all([session.id(), session.id()]), ["ses_1", "ses_1"]);
        assert.deepEqual(opened, ["app key"]);
    });

    it("replaces an ended session once, however many calls notice", async () => {
        const { opened, session } = setup();
        const first = await session.id();
        assert.deepEqual(await Promise.all([session.renew(first), session.renew(first)]), ["ses_2", "ses_2"]);
        assert.equal(await session.renew(first), "ses_2");
        assert.equal(opened.length, 2);
    });

    it("gives up when the daemon refuses, and can be asked again", async () => {
        const { server, session } = setup();
        const first = await session.id();
        server.refuses = true;
        await assert.rejects(session.renew(first), /outdated/);
        await assert.rejects(session.id(), /outdated/);

        server.refuses = false;
        assert.equal(await session.id(), "ses_2");
    });

    it("ends its session when the view closes, even while it is opening", async () => {
        const { closed, session } = setup();
        const opening = session.id();
        session.close();
        await opening;
        await assert.rejects(session.id(), /closed/);
        assert.deepEqual(closed, ["ses_1"]);
    });
});
