import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { inflateSync } from "node:zlib";
import {
    DaemonAuth,
    RenderChecker,
    USER,
    WycoGate,
    createDaemonApp,
    findBrowser,
    type TrialReport,
    type TryAnswer,
} from "../../dist/exports.js";
import { connectLight, install, program, view, type Uses } from "../helpers.ts";

const needsBrowser = { skip: !findBrowser() && "Chrome is not installed", concurrency: 3 };

const SECRET = "REAL_VALUE_71c3";
const MODE = { type: "object", properties: { mode: { type: "string", enum: ["Movie", "Deep work"] } }, required: ["mode"] };

/** Colors in a picture that Chrome took: a PNG with 8 bits for each channel, and no interlacing. */
function pixels(base64: string, places: number[][]): string[] {
    const png = Buffer.from(base64, "base64");
    const width = png.readUInt32BE(16);
    const size = png[25] === 6 ? 4 : 3;
    const parts: Buffer[] = [];
    for (let at = 8; at < png.length; at += png.readUInt32BE(at) + 12) {
        if (png.toString("latin1", at + 4, at + 8) === "IDAT") {
            parts.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)));
        }
    }
    const data = inflateSync(Buffer.concat(parts));
    const stride = width * size;
    const rows: Buffer[] = [];
    for (let at = 0; at < data.length; at += stride + 1) {
        const above = rows.at(-1) ?? Buffer.alloc(stride);
        const row = Buffer.from(data.subarray(at + 1, at + 1 + stride));
        row.forEach((value, i) => {
            const [a, b, c] = [i < size ? 0 : row[i - size]!, above[i]!, i < size ? 0 : above[i - size]!];
            const [pa, pb, pc] = [Math.abs(b - c), Math.abs(a - c), Math.abs(a + b - 2 * c)];
            const paeth = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
            row[i] = value + [0, a, b, (a + b) >> 1, paeth][data[at]!]!;
        });
        rows.push(row);
    }
    return places.map(([x, y]) => `#${rows[y!]!.toString("hex", x! * size, x! * size + 3)}`);
}

/** What a source is asked for real. Trying a view must never add to it. */
let calls = 0;
const checkers: RenderChecker[] = [];
after(async () => {
    await Promise.all(checkers.map((checker) => checker.close()));
    assert.equal(calls, 0);
});

/** A daemon with one view, which has a light to switch. `code` is the body of the component. */
function setup(code?: string, look?: object) {
    const checker = new RenderChecker();
    checkers.push(checker);
    const gate = new WycoGate();
    const base = {
        server_id: "home",
        description: "Home",
        input_schema: { type: "object", properties: {} },
        tiers: { full: { reduce: "full" as const } },
        tier_order: ["full"],
        attested: true,
    };
    const answer = async () => {
        calls++;
        return { percent: SECRET };
    };
    const percent = { type: "object", properties: { percent: { type: "string" } }, required: ["percent"] };
    gate.registry.register(
        { ...base, id: "home.light", shape: "action", labels: [], asks_when: "tainted", input_schema: MODE, output_schema: {} },
        answer,
    );
    gate.registry.register(
        { ...base, id: "home.level", shape: "request", labels: ["sensitive"], output_schema: percent },
        answer,
    );

    const auth = new DaemonAuth();
    const app = createDaemonApp(gate, undefined, { auth, renderChecker: checker });
    const post = async (route: string, body: object) => {
        const res = await app.request(route, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${auth.agentToken}` },
            body: JSON.stringify(body),
        });
        return { status: res.status, body: (await res.json()) as Record<string, any> };
    };
    const tryView = async (trial: object) => {
        const { status, body } = await post("/units/mood/try", trial);
        assert.ok(body.view, JSON.stringify(body));
        assert.equal(status, body.view.status === "broken" ? 400 : 200);
        return body.view as TrialReport;
    };

    gate.planUnits({ units: { mood: view({ "home.light": {}, "home.level": {} }, { input: MODE, ...(look ? { look } : {}) }) } });
    if (code) {
        gate.changeDraft("mood", {
            source: `import { useEffect, useState } from "react";
import { level, light } from "@wyco/home";
export default function V(p: Input) {
    const [on, setOn] = useState("");
    ${code}
}`,
        });
    }
    return { gate, post, tryView };
}

const tryOut = (code: string, trial: object, look?: object) => setup(code, look).tryView(trial);

const MODES = `
    const set = (mode: "Movie" | "Deep work") => () => { light({ mode }).then(() => setOn(mode)); };
    return <div>
        <h2>{on ? on + " is on" : "Choose a mode"}</h2>
        <button onClick={set("Movie")}>Movie</button>
        <button onClick={set("Deep work")}>Deep work</button>
        <button disabled={!on} onClick={() => setOn("")}>Off</button>
    </div>;`;

describe("Trying a view", needsBrowser, () => {
    it("lets it have control, as if no other app were there", async () => {
        const checker = new RenderChecker();
        checkers.push(checker);
        const gate = new WycoGate();
        connectLight(gate, { device: { save: async () => calls++ } });
        const code = `import { useEffect, useState } from "react";
import { takeControl } from "@wyco/lighting";
export default function V() {
    const [mine, setMine] = useState(false);
    useEffect(() => {
        const following = takeControl().subscribe(setMine);
        return () => following.unsubscribe();
    }, []);
    return <p>{mine ? "In control" : "Waiting"}</p>;
}`;
        gate.planUnits({ units: { mood: view({ "lighting.color": {} }) } });
        gate.changeDraft("mood", { source: code });
        const auth = new DaemonAuth();
        const app = createDaemonApp(gate, undefined, { auth, renderChecker: checker });
        const res = await app.request("/units/mood/try", {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${auth.agentToken}` },
            body: "{}",
        });
        const { view: seen } = (await res.json()) as TryAnswer;
        assert.deepEqual([seen!.status, seen!.text], ["ok", "In control"]);
    });

    it("shows a program as it runs, and says when a click starts it", async () => {
        const checker = new RenderChecker();
        checkers.push(checker);
        const gate = new WycoGate();
        connectLight(gate);
        install(gate, { mode: program({ "lighting.color": {} }) });
        const code = `import { useEffect, useState } from "react";
import { mode } from "@wyco/units";
export default function V() {
    const [text, setText] = useState("Loading");
    const [isPulled, setIsPulled] = useState(false);
    useEffect(() => {
        const reading = mode().subscribe((value) => setText(value === null ? "Cold" : "Burning"));
        return () => reading.unsubscribe();
    }, []);
    useEffect(() => {
        if (isPulled) {
            const run = mode.start().subscribe();
            return () => run.unsubscribe();
        }
    }, [isPulled]);
    return <div><p>{text}</p><button onClick={() => setIsPulled(true)}>Pull</button></div>;
}`;
        gate.planUnits({ units: { boiler: view({ mode: { start: true } }) } });
        gate.changeDraft("boiler", { source: code });
        const auth = new DaemonAuth();
        const app = createDaemonApp(gate, undefined, { auth, renderChecker: checker });
        const tryWith = async (trial: object) => {
            const res = await app.request("/units/boiler/try", {
                method: "POST",
                headers: { "Content-Type": "application/json", Authorization: `Bearer ${auth.agentToken}` },
                body: JSON.stringify(trial),
            });
            return ((await res.json()) as TryAnswer).view!;
        };
        const running = await tryWith({ clicks: ["Pull"] });
        assert.deepEqual([running.status, running.called, running.text], ["ok", ["mode"], "Burning\nPull"]);
        assert.deepEqual(running.clicks![0]!.calls, [{ id: "start:mode", input: {} }]);
        assert.match((await tryWith({ sample_data: { mode: [null] } })).text!, /^Cold/);
    });

    it("says what each click called, and which text came and went", async () => {
        const { status, text, called, clicks } = await tryOut(MODES, { clicks: ["Deep work", "off"] });
        assert.deepEqual([status, called], ["ok", []]);
        assert.match(text!, /^Choose a mode\n/);
        assert.deepEqual(clicks, [
            {
                click: "Deep work",
                calls: [{ id: "home.light", input: { mode: "Deep work" } }],
                shows: ["Deep work is on"],
                no_longer_shows: ["Choose a mode"],
            },
            { click: "off", shows: ["Choose a mode"], no_longer_shows: ["Deep work is on"] },
        ]);
    });

    it("stops at what can't be clicked, and says what can", async () => {
        const { status, clicks } = await tryOut(MODES, { clicks: ["Party", "Movie"] });
        assert.equal(status, "ok", "a wrong label is no fault of the view");
        assert.deepEqual(clicks, [
            { click: "Party", problem: "Nothing shown has this name.", names: ["Movie", "Deep work", "Off"] },
        ]);

        const problem = "It is disabled.";
        const disabled = await tryOut(MODES, { clicks: ["Off"] });
        assert.deepEqual(disabled.clicks, [{ click: "Off", problem }]);
        const part = await tryOut(`return <button disabled><b>Off</b> for now</button>;`, { clicks: ["Off"] });
        assert.deepEqual(part.clicks, [{ click: "Off", problem }]);
    });

    it("finds a thing by its label, its accessible name, or the text that reacts", async () => {
        const { clicks } = await tryOut(
            `return <div>
                <label><input type="checkbox" onChange={(e) => setOn(String(e.target.checked))} /> Repeat  it</label>
                <button aria-label="Next song" onClick={() => setOn("next")}>⏭</button>
                <ul>{["One", "Two"].map((row) => <li key={row} onClick={() => setOn(row)}><b>{row}</b></li>)}</ul>
                {["a", "b"].map((row) => <button key={row} onClick={() => setOn("removed " + row)}>Remove</button>)}
                <p>State: {on}</p>
            </div>;`,
            { clicks: ["Repeat it", "Next song", "Two", "Remove"] },
        );
        assert.deepEqual(
            clicks!.map(({ shows }) => shows),
            [["State: true"], ["State: next"], ["State: Two"], ["State: removed a"]],
        );
        assert.match(clicks![3]!.note!, /^2 things have this name/);
    });

    it("says so when a click does nothing", async () => {
        const { status, clicks } = await tryOut(`return <button>Start</button>;`, { clicks: ["Start"] });
        assert.deepEqual([status, clicks], ["ok", [{ click: "Start", note: "No text changed, and nothing was called." }]]);
    });

    it("reports what goes wrong only after a click", async () => {
        const crash = await tryOut(
            `if (on) throw new Error("no such mode"); return <button onClick={() => setOn("x")}>Start</button>;`,
            { clicks: ["Start", "Start"] },
        );
        assert.equal(crash.status, "broken");
        assert.deepEqual(crash.clicks![0], { click: "Start", no_longer_shows: ["Start"], errors: ["no such mode"] });
        assert.equal(crash.clicks![1]!.problem, "Nothing shown has this name.");
        assert.match(crash.problems!.join(), /Error: no such mode[\s\S]*Nothing is visible/);
    });

    it("reports a view that a click stops or leaves", async () => {
        const loop = await tryOut(`return <button onClick={() => { for (;;) {} }}>Start</button>;`, { clicks: ["Start"] });
        assert.match(loop.problems!.join(), /stopped responding/);
        const left = await tryOut(`return <a href="https://example.com/">Read more</a>;`, { clicks: ["Read more"] });
        assert.match(left.problems!.join(), /tried to open another page/);
    });

    it("takes a picture of the view after the last click, and only if asked", async () => {
        const code = `return <button style={{ height: on ? 500 : 50 }} onClick={() => setOn("x")}>Grow</button>;`;
        const sizeOf = ({ screenshot }: TrialReport) => {
            const png = Buffer.from(screenshot!, "base64");
            assert.equal(png.subarray(1, 4).toString(), "PNG");
            return [png.readUInt32BE(16), png.readUInt32BE(20)];
        };
        const [width, height] = sizeOf(await tryOut(code, { screenshot: true }));
        const [sameWidth, higher] = sizeOf(await tryOut(code, { screenshot: true, clicks: ["Grow"] }));
        assert.ok(width! > 400 && sameWidth === width, `${width} and ${sameWidth}`);
        assert.ok(height! < 300 && higher! > 500, `${height} and ${higher}`);
        assert.ok(!("screenshot" in (await tryOut(code, {}))));
    });

    it("shows the title bar in the picture, in the colors of the view", async () => {
        const code = `return <p>Hi</p>;`;
        const colors = { background: "#1c120b", text: "#f3dfc1", line: "#6b4a2b", accent: "#e0a458" };
        const colorsAt = async (look: object | undefined, places: number[][]) => {
            const { screenshot } = await tryOut(code, { screenshot: true }, look);
            return pixels(screenshot!, places);
        };
        // In the title bar, in the view, and between them
        const places = [[300, 5], [300, 120], [300, 44]];
        assert.deepEqual(await colorsAt({ colors }, places), ["#1c120b", "#1c120b", "#6b4a2b"]);
        assert.deepEqual((await colorsAt(undefined, places)).slice(0, 2), ["#ffffff", "#ffffff"]);
    });

    it("lets a view reach the edges of its tile", async () => {
        const code = `return <div style={{ background: "#ff0000", height: 200 }}>Hi</div>;`;
        const cornerOf = async (look?: object) => pixels((await tryOut(code, { screenshot: true }, look)).screenshot!, [[2, 48]]);
        assert.deepEqual(await cornerOf({ edge_to_edge: true }), ["#ff0000"]);
        assert.deepEqual(await cornerOf(), ["#ffffff"]);
    });

    it("holds nothing real: neither data nor what the user has the view opened with", async () => {
        const { gate, tryView } = setup(
            `useEffect(() => { const s = level({}).subscribe((l) => setOn(l.percent)); return () => s.unsubscribe(); }, []);
            return <p>{p.mode} {on}</p>;`,
        );
        assert.equal(gate.updateInput({ unitId: "mood", input: { mode: "Deep work" }, by: USER }).status, "ok");
        const { text, called } = await tryView({ sample_data: { "home.level": { percent: "40" } } });
        assert.deepEqual([text, called], ["Movie 40", ["home.level"]]);
    });

    it("says what is wrong with the code, and with the values for it", async () => {
        const { post } = setup();
        const problemsWith = async (attempt: object) => (await post("/units/mood/try", attempt)).body.diagnostics.join();
        assert.match(await problemsWith({}), /no code yet/);
        assert.match(await problemsWith({ source: `export default () => <p>{nothing}</p>;` }), /Cannot find name 'nothing'/);

        const source = `export default (p: Input) => <p>{p.mode}</p>;`;
        const wrong = { input: { mode: "Party" }, sample_data: { "home.level": { percent: 4 } } };
        assert.match(await problemsWith({ source, ...wrong }), /^input: \/mode[\s\S]*sample_data: "home\.level" \/percent/);

        assert.equal((await post("/units/none/try", {})).status, 404);
        assert.equal((await post("/units/mood/try", { clicks: Array(11).fill("x") })).status, 400);
    });
});

describe("A view with parts that the user can turn off", needsBrowser, () => {
    const USES = { "home.light": { optional: true }, "home.level": { optional: true } };
    const shows = (body: string) => `import { useEffect, useState } from "react";
import { level, light } from "@wyco/home";
export default function V(p: Input) {
    const [percent, show] = useState("");
    useEffect(() => { const s = level?.({}).subscribe((l) => show(l.percent)); return () => s?.unsubscribe(); }, []);
    ${body}
}`;
    const WORKS = shows(`return <main>
        <p>Level {level ? percent : "not shown"}</p>
        {light && <button onClick={() => void light?.({ mode: "Movie" })}>Movie</button>}
    </main>`);

    const setupWith = (uses: Uses = USES) => {
        const world = setup();
        world.gate.planUnits({ units: { mood: view(uses, { input: MODE }) } });
        const attempt = async (trial: object) => (await world.post("/units/mood/try", trial)).body;
        return { ...world, attempt };
    };

    it("can be looked at without them", async () => {
        const { attempt } = setupWith();
        const sample_data = { "home.level": { percent: "40" } };
        const whole = await attempt({ source: WORKS, sample_data });
        assert.equal(whole.ok, true, JSON.stringify(whole));
        assert.match(whole.view.text, /Level 40[\s\S]*Movie/);

        const without = await attempt({ without: ["home.light", "home.level"], sample_data });
        assert.deepEqual([without.ok, without.view.text, without.view.called ?? []], [true, "Level not shown", []]);
    });

    it("is refused if it breaks without one of them, and says which", async () => {
        const { attempt, post, gate } = setupWith();
        const source = shows(`if (!light) { throw new Error("No light"); } return <p>{percent} {p.mode}</p>;`);
        const tried = await attempt({ source });
        assert.equal(tried.ok, false);
        assert.match(tried.diagnostics.join("\n"), /^Without "home\.light", which is optional: .*No light/);
        assert.doesNotMatch(tried.diagnostics.join("\n"), /Without "home\.level"/);

        // Looking at it without the other one doesn't hide that
        assert.equal((await attempt({ without: ["home.level"] })).ok, true);
        const submitted = (await post("/units/submit", { unit_ids: ["mood"] })).body;
        assert.match(submitted.diagnostics.mood.join("\n"), /Without "home\.light", which is optional/);
        assert.equal(gate.getUnit("mood")!.waiting, null);
    });

    it("has to show something without all of them too", async () => {
        const { attempt } = setupWith();
        const tried = await attempt({ source: shows(`return <div>{light && <b>Light</b>}{level && <b>Level</b>}</div>;`) });
        assert.match(tried.diagnostics.join("\n"), /^Without all that is optional: Nothing is visible\./);
    });

    it("isn't blamed for what is wrong with the whole view too", async () => {
        const { attempt } = setupWith();
        const broken = await attempt({ source: shows(`if (percent !== "never") { throw new Error("Always"); } return <p>Hi</p>;`) });
        assert.match(broken.diagnostics.join("\n"), /Always/);
        assert.doesNotMatch(broken.diagnostics.join("\n"), /Without/);
    });

    it("can only be looked at without what is marked as optional", async () => {
        const { attempt } = setupWith({ ...USES, "home.level": {} });
        const { ok, diagnostics } = await attempt({
            source: `export default (p: Input) => <p>{p.mode}</p>;`,
            without: ["home.level", "home.light", "home.other"],
        });
        assert.equal(ok, false);
        assert.deepEqual(
            diagnostics.map((problem: string) => problem.match(/"(.*?)" isn't marked as optional/)?.[1]),
            ["home.level", "home.other"],
        );
    });

    it("isn't in control of a device that it can't change", async () => {
        const world = setup();
        connectLight(world.gate);
        const uses = { "lighting.color": { optional: true } };
        world.gate.planUnits({ units: { mood: view(uses) } });
        const source = `import { useEffect, useState } from "react";
import { color, inControl } from "@wyco/lighting";
export default function V() {
    const [mine, setMine] = useState<boolean | null>(null);
    useEffect(() => { const s = inControl().subscribe(setMine); return () => s.unsubscribe(); }, []);
    return <p>{String(mine)} {String(!!color)}</p>;
}`;
        const text = async (trial: object) => (await world.post("/units/mood/try", trial)).body.view.text;
        assert.equal(await text({ source }), "true true");
        assert.equal(await text({ without: ["lighting.color"] }), "false false");
    });
});

describe("Watching a view over time", needsBrowser, () => {
    const TICKING = {
        server_id: "host",
        description: "Load",
        input_schema: { type: "object", properties: {} },
        output_schema: { type: "object", properties: { load: { type: "number" } }, required: ["load"] },
        tiers: { full: { reduce: "full" as const } },
        tier_order: ["full"],
        attested: true,
    };

    /** A view that can follow a stream of readings. */
    const watchWith = (body: string) => {
        const world = setup();
        world.gate.registry.register({ ...TICKING, id: "host.load", shape: "stream", labels: [] }, () => {
            calls++;
            throw new Error("Nothing real is read");
        });
        world.gate.planUnits({ units: { mood: view({ "host.load": {}, "home.light": {} }) } });
        world.gate.changeDraft("mood", {
            source: `import { useEffect, useState } from "react";
import { load } from "@wyco/host";
import { light } from "@wyco/home";
export default function V() { ${body} }`,
        });
        return { ...world, attempt: async (trial: object) => (await world.post("/units/mood/try", trial)).body };
    };

    const READINGS = `
        const [{ seen, high }, count] = useState({ seen: 0, high: 0 });
        useEffect(() => {
            const following = load().subscribe((l) => count((s) => ({ seen: s.seen + 1, high: l.load >= 90 ? s.high + 1 : 0 })));
            return () => following.unsubscribe();
        }, []);
        return <p>{seen} readings, {high} high</p>;`;

    it("sends values at their time, and says what changed since the last look", async () => {
        const started = Date.now();
        const { ok, view: seen } = await watchWith(READINGS).attempt({
            watch: [60, 5.5, 20.5],
            timeline: { "host.load": [{ at: 0, every: 1, value: { load: 20 } }, { at: 10, every: 1, value: { load: 95 } }] },
        });
        assert.equal(ok, true, JSON.stringify(seen));
        assert.deepEqual(
            seen.moments.map(({ at, shows }: { at: number; shows: string[] }) => [at, ...shows]),
            [[5.5, "6 readings, 0 high"], [20.5, "21 readings, 11 high"], [60, "60 readings, 50 high"]],
        );
        assert.deepEqual(seen.moments[0].calls, [{ id: "host.load", input: {} }]);
        assert.ok(!("pictures" in seen));
        assert.ok(Date.now() - started < 20_000, "nobody waits for that minute");
    });

    it("moves timers, dates, frames and animations together", async () => {
        const { view: seen } = await watchWith(`
            const [text, show] = useState("");
            useEffect(() => {
                const [date, began] = [Date.now(), performance.now()];
                let ticks = 0;
                let frame = 0;
                const draw = () => { frame = performance.now(); requestAnimationFrame(draw); };
                draw();
                const timer = setInterval(() => {
                    ticks++;
                    const width = getComputedStyle(document.querySelector(".bar")!).width;
                    const passed = [Date.now() - date, new Date().getTime() - date, performance.now() - began];
                    show([ticks, ...passed, width, frame > 0 && performance.now() - frame <= 50].join(" "));
                }, 1000);
                return () => clearInterval(timer);
            }, []);
            return <div>
                <style>{"@keyframes grow { from { width: 0 } to { width: 100px } } .bar { animation: grow 10s linear both }"}</style>
                <div className="bar" /><p>{text}</p>
            </div>;`).attempt({ watch: [5.01, 30] });
        const [early, late] = seen.moments.map(({ shows }: { shows: string[] }) => shows[0]!.split(" "));
        assert.deepEqual([...early.slice(0, 4), early[5]], ["5", "5000", "5000", "5000", "true"]);
        assert.ok(Math.abs(parseFloat(early[4]) - 50) <= 2, early[4]);
        assert.deepEqual([late[0], late[4]], [late[1] / 1000 + "", "100px"]);
    });

    it("takes a picture of each moment, in which an animation stands where it is then", async () => {
        const { view: seen } = await watchWith(`
            return <div style={{ height: 100 }}>
                <style>{"@keyframes redden { from { background: #000000 } to { background: #ff0000 } } .box { height: 100px; animation: redden 10s linear both }"}</style>
                <div className="box">Hi</div>
            </div>;`).attempt({ watch: [0.5, 5, 12], screenshot: true });
        assert.ok(!("screenshot" in seen));
        const reds = seen.pictures.map((picture: string) => parseInt(pixels(picture, [[300, 100]])[0]!.slice(1, 3), 16));
        assert.equal(reds.length, 3);
        assert.ok(reds[0] < 20 && Math.abs(reds[1] - 128) < 8 && reds[2] === 255, reds.join());
    });

    it("clicks first, and then watches what comes of it", async () => {
        const { view: seen } = await watchWith(`
            const [text, show] = useState("Ready");
            const run = () => { show("Working"); light({ mode: "Movie" }).then(() => setTimeout(() => show("Done"), 8000)); };
            return <div><p>{text}</p><button onClick={run}>Start</button></div>;`).attempt({ clicks: ["Start"], watch: [3, 9] });
        assert.deepEqual(seen.clicks[0].shows, ["Working"]);
        const [first, second] = seen.moments;
        assert.deepEqual([first.shows[0], first.calls], ["Working", [{ id: "home.light", input: { mode: "Movie" } }]]);
        assert.deepEqual([second.shows, second.no_longer_shows], [["Done"], ["Working"]]);
    });

    it("reports what goes wrong only later", async () => {
        const body = (late: string) => `
            const [isLate, setIsLate] = useState(false);
            useEffect(() => { const t = setTimeout(() => setIsLate(true), 7000); return () => clearTimeout(t); }, []);
            if (isLate) { ${late} }
            return <p>Fine</p>;`;
        const { ok, diagnostics, view: seen } = await watchWith(body(`throw new Error("Too late");`)).attempt({ watch: [1, 8] });
        assert.deepEqual([ok, seen.status], [false, "broken"]);
        assert.match(diagnostics.join("\n"), /Too late[\s\S]*Nothing is visible any more after 8 seconds/);

        // Timers without a delay don't keep time from passing
        const busy = await watchWith(`
            const [n, set] = useState(0);
            useEffect(() => { const again = () => { set((m) => m + 1); setTimeout(again, 0); }; again(); }, []);
            return <p>{n > 500 ? "Many" : "Few"}</p>;`).attempt({ watch: [1] });
        assert.deepEqual(busy.view.moments[0].shows, ["Many"]);
    });

    it("says what is wrong with the times", async () => {
        const { attempt, post } = watchWith(`return <p>Hi</p>;`);
        const problemsWith = async (trial: object) => (await attempt(trial)).diagnostics.join("\n");
        const at = (...times: number[]) => times.map((second) => ({ at: second, value: { load: 1 } }));
        assert.match(await problemsWith({ timeline: { "host.load": at(0) } }), /^timeline: say in `watch`/);
        const watch = [1];
        assert.match(await problemsWith({ watch, timeline: { "host.load": at(2, 1) } }), /"host\.load" needs a later `at`/);
        assert.match(await problemsWith({ watch, timeline: { "home.light": at(0) } }), /"home\.light" isn't a stream/);
        assert.match(await problemsWith({ watch, timeline: { "host.other": at(0) } }), /no access to "host\.other"/);
        assert.match(await problemsWith({ watch, timeline: { "host.load": [{ at: 0, value: {} }] } }), /"host\.load" .*load/);
        const often = [{ at: 0, every: 0.1, value: { load: 1 } }];
        assert.match(await problemsWith({ watch: [600], timeline: { "host.load": often } }), /more than 5000 values/);
        assert.equal((await post("/units/mood/try", { watch: [601] })).status, 400);
        assert.equal((await post("/units/mood/try", { watch: [1, 2, 3, 4, 5, 6, 7] })).status, 400);
    });

    it("opens a view without motion everywhere else", async () => {
        const body = `return <p>{matchMedia("(prefers-reduced-motion: reduce)").matches ? "Still" : "Moving"}</p>;`;
        const { view: seen } = await watchWith(body).attempt({ watch: [1] });
        assert.deepEqual([seen.text, seen.moments[0].shows], ["Still", ["Moving"]]);
    });
});
