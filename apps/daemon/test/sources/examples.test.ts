import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type { UnitManifest } from "@wyco/core";
import { firstValueFrom } from "rxjs";
import {
    DaemonAuth,
    McpServerManager,
    RenderChecker,
    WycoGate,
    createDaemonApp,
    findBrowser,
    parseWycoYaml,
} from "../../dist/exports.js";
import { install, view } from "../helpers.ts";

const EXAMPLES = path.resolve(import.meta.dirname, "../../../../examples");
const SERVERS = path.join(EXAMPLES, "servers");
const APPS = path.join(EXAMPLES, "apps");

/** wyco with the example sources. Only the songs are read here: the rest needs a TV or the internet. */
const gate = new WycoGate();
const manager = new McpServerManager();
const renderChecker = new RenderChecker();
before(async () => {
    gate.registry.loadConfig(parseWycoYaml(fs.readFileSync(path.join(SERVERS, "wyco.yaml"), "utf8")));
    await manager.connectAll(gate.registry, SERVERS, () => "127.0.0.1");
});
after(() => Promise.all([manager.shutdown(), renderChecker.close()]));

describe("The example apps", () => {
    const auth = new DaemonAuth();
    const app = createDaemonApp(gate, undefined, { auth, renderChecker });
    const post = async (route: string, body: object) => {
        const res = await app.request(route, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${auth.shellToken}` },
            body: JSON.stringify(body),
        });
        const answer = (await res.json()) as Record<string, any>;
        assert.equal(res.status, 200, JSON.stringify(answer, null, 2));
        return answer;
    };

    for (const name of fs.readdirSync(APPS)) {
        it(`${name} fits its sources, and shows something`, async () => {
            const read = (file: string) => fs.readFileSync(path.join(APPS, name, file), "utf8");
            const { units } = JSON.parse(read("wyco.json")) as { units: Record<string, UnitManifest> };
            await post("/units/plan", { units });
            const code = Object.entries(units).map(([id, { runs }]) => {
                return [id, { source: read(`${id}.${runs === "screen" ? "tsx" : "ts"}`) }];
            });
            const sent = await post("/units/source", { units: Object.fromEntries(code) });
            for (const [id, { runs }] of Object.entries(units)) {
                const { update, render } = sent.units[id];
                assert.equal(update, "awaiting_approval");
                if (runs === "screen" && findBrowser()) {
                    assert.equal(render.status, "ok", JSON.stringify(render));
                    assert.deepEqual(render.warnings ?? [], []);
                }
            }
        });
    }
});

describe("The music source", () => {
    const listen = () => {
        install(gate, { player: view({ "music.songs": {}, "music.song": {} }) });
        const { id: sessionId } = gate.calls.openSession("player");
        return async (capabilityId: string, input = {}) => {
            const call = gate.calls.callAsUnit({ sessionId, capabilityId, input });
            assert.ok(call.status === "ok");
            return (await firstValueFrom(call.signal$)).value as any;
        };
    };

    it("lists the songs with their artists, and sends one as it is", async () => {
        const ask = listen();
        const songs = await ask("music.songs");
        assert.deepEqual(songs.map(({ title }: { title: string }) => title), ["Night Shift", "Paper Boats", "Slow Morning"]);
        const [{ id, artist }] = songs;
        assert.equal(artist, "wyco");
        const { base64 } = await ask("music.song", { id });
        assert.ok(Buffer.from(base64, "base64").equals(fs.readFileSync(path.join(SERVERS, "music", id))));
    });

    it("sends nothing else from this computer", async () => {
        const ask = listen();
        for (const id of ["README.md", "../wyco.yaml", path.join(SERVERS, "wyco.yaml"), "./wyco - Night Shift.mp3"]) {
            await assert.rejects(ask("music.song", { id }), /There is no song/);
        }
    });
});

describe("The Roku source", () => {
    it("says that what is on is private", () => {
        const isPrivate = (id: string) => gate.registry.get(id)!.descriptor.labels.includes("sensitive");
        assert.deepEqual(
            ["roku.now-playing", "roku.active-app", "roku.media-player-state", "roku.apps"].map(isPrivate),
            [true, true, true, false],
        );
    });
});
