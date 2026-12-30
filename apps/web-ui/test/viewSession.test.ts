import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ViewSession } from "../src/viewSession.ts";

function setup() {
    const opened: string[] = [];
    const closed: string[] = [];
    const server = { refuses: false, isDown: false };
    const session = new ViewSession("unit", "key", {
        open: async (unitId, viewKey) => {
            if (server.isDown) {
                throw new TypeError("Failed to fetch");
            }
            if (server.refuses) {
                return null;
            }
            opened.push(`${unitId} ${viewKey}`);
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
        assert.deepEqual(opened, ["unit key"]);
    });

    it("replaces an ended session once, however many calls notice", async () => {
        const { opened, session } = setup();
        const first = (await session.id())!;
        const renew = () => {
            session.forget(first);
            return session.id();
        };
        assert.deepEqual(await Promise.all([renew(), renew()]), ["ses_2", "ses_2"]);
        assert.equal(await renew(), "ses_2");
        assert.equal(opened.length, 2);
    });

    it("tells a refusal from a daemon that is gone, and can be asked again after both", async () => {
        const { server, session } = setup();
        server.refuses = true;
        assert.equal(await session.id(), null);
        server.isDown = true;
        await assert.rejects(session.id(), /Failed to fetch/);

        server.refuses = server.isDown = false;
        assert.equal(await session.id(), "ses_1");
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
