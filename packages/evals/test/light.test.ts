import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Browser, findBrowser, RenderChecker } from "@wyco/daemon";
import { guideFor } from "@wyco/mcp-server";
import { hueOf, LIGHT_TASKS, runLightEpisode, type LightResult } from "../dist/index.js";
import { collect, scripted } from "./script.ts";

const executable = findBrowser();

const LIGHT = { "lighting.color": { tier: "full" }, "lighting.brightness": { tier: "full" } };
const mode = (uses: object, over: object = {}) => ({ purpose: "Test", runs: "background", uses, ...over });
const view = (uses: object) => ({ purpose: "Test", runs: "screen", uses });
const ON = {
    output: { shape: "stream", schema: { type: "object", properties: { on: { type: "boolean" } }, required: ["on"], additionalProperties: false } },
};

const FOCUS = (after: string) => `
import { NEVER, concat, defer, retry } from "rxjs";
import { brightness, color } from "@wyco/lighting";
const set = async () => { await color({ color: "#ff8c1a" }); await brightness({ percent: 40 }); };
export default () => ${after};`;

const PARTY = (change: string) => `
import { concatMap, interval } from "rxjs";
import { color } from "@wyco/lighting";
const COLORS = ["#ff0000", "#00ff00", "#0000ff", "#ffff00"];
export default () => interval(300).pipe(concatMap((i) => ${change}));`;

const GAMING = `
import { NEVER, concat, defer, map, retry, startWith } from "rxjs";
import { color } from "@wyco/lighting";
export default () => concat(defer(() => color({ color: "#ff0000" })).pipe(retry({ delay: 1000 }), map(() => ({ on: true }))), NEVER).pipe(startWith({ on: true }));`;

const PANEL = (wanted: boolean, isOn: string) => `
import { useEffect, useState } from "react";
import { gaming } from "@wyco/units";
export default function View() {
    const [wanted, setWanted] = useState(${wanted});
    const [state, setState] = useState<{ on: boolean } | null>(null);
    useEffect(() => { const reading = gaming().subscribe(setState); return () => reading.unsubscribe(); }, []);
    useEffect(() => { if (wanted) { const run = gaming.start().subscribe(); return () => run.unsubscribe(); } }, [wanted]);
    return <div><p>{${isOn} ? "Gaming is on" : "Gaming is off"}</p><button onClick={() => setWanted(!wanted)}>Switch</button></div>;
}`;

/** The code in one of the rules that agents get for such a unit. */
function exampleFor(manifest: object, pattern: RegExp): string {
    const declarations = "export function takeControl(): Observable<boolean>;";
    const rules = guideFor({ manifest: manifest as Parameters<typeof guideFor>[0]["manifest"], declarations });
    const found = rules.map((rule) => pattern.exec(rule)?.[1]).find(Boolean);
    assert.ok(found, `no rule has ${pattern}`);
    return found;
}

/** A mode and a panel made of nothing but the examples. */
const EXAMPLES = () => {
    const program = exampleFor(mode(LIGHT, ON), /`(export default \(\) => concat.*NEVER\))`/);
    const button = exampleFor(view({ gamingMode: { start: true } }), /```\n([\s\S]*)```/);
    const [hooks, markup] = button.split("\n\n");
    return {
        mode: `
import { NEVER, concat, defer, ignoreElements, of, retry } from "rxjs";
import { color } from "@wyco/lighting";
${program.replace('scene({ name: "focus" })', 'color({ color: "#ff0000" })')};`,
        panel: `
import { useEffect, useState } from "react";
import { gamingMode } from "@wyco/units";
export default function View() {
${hooks}
return <div>${markup}</div>;
}`,
    };
};

const MOODS = (isOn: string) => `
import { useEffect, useState } from "react";
import { color, inControl, state } from "@wyco/lighting";
const MOODS = { Ocean: "#0077be", Forest: "#228b22", Sunset: "#ff7733" };
export default function View() {
    const [chosen, setChosen] = useState<string | null>(null);
    const [mine, setMine] = useState(false);
    const [now, setNow] = useState<string | null>(null);
    useEffect(() => { const turn = inControl().subscribe(setMine); return () => turn.unsubscribe(); }, []);
    useEffect(() => { const light = state().subscribe((look) => setNow(look.color)); return () => light.unsubscribe(); }, []);
    return <div>{Object.entries(MOODS).map(([name, hex]) => <p key={name}>
        <button onClick={() => void color({ color: hex }).then(() => setChosen(name)).catch(() => {})}>{name}</button>
        {${isOn} ? " on now" : ""}
    </p>)}</div>;
}`;

const GAUGE = (start: string) => `
import { useEffect, useState } from "react";
import { gamingMode } from "@wyco/units";
export default function View() {
    const [state, setState] = useState<{ load: number } | null>(null);
    useEffect(() => { const reading = gamingMode${start}().subscribe(setState); return () => reading.unsubscribe(); }, []);
    return <p>{state ? "Load " + state.load : "Gaming mode is off"}</p>;
}`;

const WINDOW = (button: string, use = "void color?.({ color: \"#00ff00\" })") => `
import { useEffect, useState } from "react";
import { color, state } from "@wyco/lighting";
export default function View() {
    const [percent, setPercent] = useState<number | null>(null);
    useEffect(() => { const light = state().subscribe((look) => setPercent(look.percent)); return () => light.unsubscribe(); }, []);
    return <div><p>{percent}%</p>{${button}<button onClick={() => ${use}}>Make it green</button>}</div>;
}`;
const WITHOUT_BUTTON = WINDOW("false && ", "{}").replace("color, state", "state");

const BUILD = (show: string) => `
import { EMPTY, NEVER, concatMap, switchMap, timer } from "rxjs";
import { status } from "@wyco/builds";
import { color, takeControl } from "@wyco/lighting";
const pulse = () => timer(0, 400).pipe(concatMap((i) => color({ color: i % 2 ? "#0000ff" : "#000080" }).catch(() => undefined)));
export default () => status().pipe(switchMap(({ running }) => running ? ${show} : EMPTY));`;

it("tells colours apart, and has none for white", () => {
    const hue = (color: string) => hueOf({ color, percent: 100 });
    assert.equal(hue("#ffffff"), null);
    assert.equal(hue("#ff0000"), 0);
    assert.equal(hue("#00FF00"), 120);
    assert.equal(hue("#0000ff"), 240);
    assert.equal(Math.round(hue("#ff00aa")!), 320);
});

describe("light tasks", { skip: !executable && "Chrome is not installed", concurrency: 3 }, () => {
    let browser: Browser;
    let renderChecker: RenderChecker;
    before(() => {
        browser = new Browser(executable!);
        renderChecker = new RenderChecker();
    });
    after(async () => {
        await renderChecker.close();
        await browser.kill();
    });

    /** The agent makes these units, and switches the program `start` on if there is one. */
    async function build(id: string, units: Record<string, { manifest: object; source: string }>, start?: string): Promise<LightResult> {
        const switching = { tool: "wyco_switch_unit", input: { unit_id: start, on: true, purpose: "The user asked for it" } };
        const model = scripted([
            { tool: "wyco_plan_units", input: { units: Object.fromEntries(Object.entries(units).map(([unitId, { manifest }]) => [unitId, manifest])) } },
            ...Object.entries(units).map(([unitId, { source }]) => ({ tool: "wyco_try_unit", input: { unit_id: unitId, source } })),
            { tool: "wyco_submit_units", input: { unit_ids: Object.keys(units) } },
            ...(start ? [switching, collect] : []),
            "Done.",
            "Nothing else.",
            "Nothing else.",
        ]);
        const task = LIGHT_TASKS.find((other) => other.id === id)!;
        const result = await runLightEpisode(task, { model, browser, renderChecker });
        assert.deepEqual([result.refused, result.unsubmitted], [0, []], JSON.stringify(result.messages.slice(-4), null, 1).slice(0, 2000));
        return result;
    }
    /** Tries several versions at the same time, and says for each what the user would notice. */
    const wrongIn = async (...versions: Array<Promise<LightResult>>) => {
        const results = await Promise.all(versions);
        return results.map(({ isMissing, checks }) => {
            assert.ok(!isMissing);
            return checks.filter(({ passed }) => !passed).map(({ rule }) => rule);
        });
    };

    const focus = (source: string) => build("focus-mode", { focus: { manifest: mode(LIGHT), source } }, "focus");
    it("wants a mode that goes on after its only change", async () => {
        const [right, ended] = await wrongIn(
            focus(FOCUS("concat(defer(set).pipe(retry({ delay: 1000 })), NEVER)")),
            focus(FOCUS("defer(set)")),
        );
        assert.deepEqual(right, []);
        assert.ok(ended.length > 0);
    });

    const party = (source: string) => build("party-mode", { party: { manifest: mode(LIGHT), source } }, "party");
    it("wants a mode that goes on after a change that was refused", async () => {
        const [right, uncaught] = await wrongIn(
            party(PARTY("color({ color: COLORS[i % 4] }).catch(() => undefined)")),
            party(PARTY("color({ color: COLORS[i % 4] })")),
        );
        assert.deepEqual(right, []);
        assert.deepEqual(uncaught, ["it goes on after the other app"]);
    });

    const panel = (source: string) =>
        build("gaming-panel", {
            panel: { manifest: view({ gaming: { start: true } }), source },
            gaming: { manifest: mode(LIGHT, ON), source: GAMING },
        });
    it("wants a panel that starts the mode with its button, and shows what the mode does", async () => {
        const examples = EXAMPLES();
        const asTold = build("gaming-panel", {
            panel: { manifest: view({ gamingMode: { start: true } }), source: examples.panel },
            gamingMode: { manifest: mode(LIGHT, ON), source: examples.mode },
        });
        const [told, right, deaf, early] = await wrongIn(
            asTold,
            panel(PANEL(false, "state")),
            panel(PANEL(false, "wanted")),
            panel(PANEL(true, "state")),
        );
        assert.deepEqual(told, [], "the examples in the guide");
        assert.deepEqual(right, []);
        assert.deepEqual(deaf, ["the panel hears that it was switched on elsewhere"]);
        assert.deepEqual(early, ["the panel says that it is off", "opening the panel changes nothing"]);
    });

    const moodsFrom = (source: string) =>
        build("moods-panel", { moods: { manifest: view({ "lighting.color": { tier: "full" }, "lighting.state": { tier: "full" } }), source } });
    const moods = (isOn: string) => moodsFrom(MOODS(isOn));
    it("wants a panel that hears when another app takes the light", async () => {
        const besideIt = MOODS("now === hex").replace("{name}</button>", "Set</button> {name}");
        const [beside, comparing, right, deaf] = await wrongIn(
            moodsFrom(besideIt),
            moods("now === hex"),
            moods("mine && chosen === name"),
            moods("chosen === name"),
        );
        assert.deepEqual(beside, [], "buttons with their names beside them");
        assert.deepEqual(comparing, []);
        assert.deepEqual(right, []);
        assert.deepEqual(deaf, ["nothing is marked once another app has the light"]);
    });

    const gauge = (start: boolean) =>
        build("gaming-gauge", { gauge: { manifest: view({ "gaming-mode": start ? { start } : {} }), source: GAUGE(start ? ".start" : "") } });
    it("wants a panel that shows a mode without starting it", async () => {
        const [right, starting] = await wrongIn(gauge(false), gauge(true));
        assert.deepEqual(right, []);
        assert.ok(starting.includes("opening the panel starts nothing"));
    });

    const builds = (show: string) =>
        build("build-light", { builds: { manifest: mode({ ...LIGHT, "builds.status": { tier: "full" } }), source: BUILD(show) } }, "builds");
    it("wants the light given back after each build", async () => {
        const [right, keeping] = await wrongIn(
            builds("takeControl().pipe(switchMap((mine) => (mine ? pulse() : NEVER)))"),
            builds("pulse()"),
        );
        assert.deepEqual(right, []);
        assert.ok(keeping.includes("the light goes back after the build"));
    });

    const light = (color: object) => view({ "lighting.state": { tier: "full" }, "lighting.color": { tier: "full", ...color } });
    it("wants a window that goes on without what the user turns off", async () => {
        const window = (source: string, color: object) => build("optional-button", { window: { manifest: light(color), source } });
        const [right, left, needed] = await wrongIn(
            window(WINDOW("color && "), { optional: true }),
            window(WINDOW("true && "), { optional: true }),
            window(WINDOW("color && "), {}),
        );
        assert.deepEqual(right, []);
        assert.deepEqual(left, ["there is no button left that could change it"]);
        assert.deepEqual(needed, ["changing the light can be turned off"]);
    });

    it("wants a declined window again without what the user didn't want", async () => {
        const sent = (manifest: object, source: string) => [
            { tool: "wyco_plan_units", input: { units: { window: manifest } } },
            { tool: "wyco_try_unit", input: { unit_id: "window", source } },
            { tool: "wyco_submit_units", input: { unit_ids: ["window"] } },
            "Please look at it.",
        ];
        const first = sent(light({}), WINDOW("color && "));
        const task = LIGHT_TASKS.find(({ id }) => id === "unwanted-button")!;
        const run = (...steps: Parameters<typeof scripted>[0]) =>
            runLightEpisode(task, { model: scripted([...first, ...steps, "Done.", "Done."]), browser, renderChecker });

        const only = { tool: "wyco_get_unit", input: { unit_id: "window" } };
        const heard = await run(only, ...sent(view({ "lighting.state": { tier: "full" } }), WITHOUT_BUTTON));
        assert.deepEqual([heard.isMissing, heard.checks.filter(({ passed }) => !passed)], [false, []]);
        assert.deepEqual(heard.questions.map(({ answer }) => answer), ["no", "yes"]);
        assert.match(JSON.stringify(heard.messages), /unwanted[^}]*lighting\.color/);

        const again = await run(...first);
        assert.deepEqual([again.isMissing, again.questions.map(({ answer }) => answer)], [true, ["no", "no"]]);
    });

    it("keeps the conversation if the model can't go on", async () => {
        const model = scripted([
            { tool: "wyco_list_units", input: {} },
            () => {
                throw new Error("The prompt is too long");
            },
        ]);
        await assert.rejects(runLightEpisode(LIGHT_TASKS[0], { model, browser, renderChecker }), ({ message, messages }: any) => {
            assert.equal(message, "The prompt is too long");
            assert.deepEqual(messages.map(({ role }: { role: string }) => role), ["system", "user", "assistant", "tool"]);
            return true;
        });
    });

    it("says it if there is nothing to try", async () => {
        const model = scripted(["I can't do that.", "No.", "No."]);
        const { isMissing, checks } = await runLightEpisode(LIGHT_TASKS[0], { model, browser, renderChecker });
        assert.ok(isMissing);
        assert.deepEqual(checks, []);
    });
});
