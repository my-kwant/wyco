import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    EXAMPLE,
    MANIFEST_FORMS,
    MANIFEST_TASKS,
    findMistakes,
    findUnknownGrants,
    grade,
    type AppDescription,
} from "../dist/index.js";

type Manifest = Record<string, any>;

const FORM = MANIFEST_FORMS.units!;
const task = (id: string) => MANIFEST_TASKS.find((t) => t.id === id)!;

/** What reading the right manifest for a request gives, after a change to it. */
function readChanged(id: string, change: (manifest: Manifest) => void) {
    const { expected, saved, current } = task(id);
    // Shares no objects with the task
    const manifest = JSON.parse(JSON.stringify(FORM.write(expected)));
    change(manifest);
    return FORM.read(manifest, saved ?? {}, current?.app);
}

function mistakesIn(id: string, change: (manifest: Manifest) => void): string[] {
    const { app, problems } = readChanged(id, change);
    assert.ok(app, problems.join("\n"));
    return grade(task(id), app).map((mistake) => `${mistake.kind}: ${mistake.text}`);
}

describe("Grading the manifests of units", () => {
    it("finds no mistakes in the right answer to any request", () => {
        for (const request of MANIFEST_TASKS) {
            const { app, problems } = readChanged(request.id, () => {});
            assert.ok(app, `${request.id}: ${problems.join("\n")}`);
            assert.deepEqual(grade(request, app), [], request.id);
            assert.deepEqual(findUnknownGrants(app), [], request.id);
        }
        const example = FORM.read(FORM.write(EXAMPLE), {});
        assert.deepEqual(findMistakes(EXAMPLE, example.app as AppDescription), []);
    });

    it("explains the form with the schema that judges it", () => {
        assert.match(FORM.schema, /^\/\*\*[\s\S]*runs: z\.enum[\s\S]*\.strict\(\);$/);
        assert.match(readChanged("view-and-program", (m) => { m.extra = true; }).problems.join(), /extra/);
    });

    it("tells too much access from too little", () => {
        const mistakes = mistakesIn("saved-state", ({ units }) => {
            const [view, watcher] = [units["nas-view"].uses, units["nas-watcher"].uses];
            delete view["nas.service.restart"].confirm;
            view["nas.shares.list"].tier = "full";
            delete watcher["nas.metrics.watch"];
            watcher["nas.fan.setTargetTemp"] = { confirm: "per_invocation" };
        });
        assert.deepEqual(mistakes.sort(), [
            "missing: watcher: nas.metrics.watch",
            "too_much: view: nas.service.restart does not ask first",
            "too_much: view: nas.shares.list at full instead of metadata_only",
            "too_much: watcher: nas.fan.setTargetTemp",
        ]);
    });

    it("compares units by what they do, whatever they are called", () => {
        const renamed = mistakesIn("three-windows", (m) => {
            m.units = JSON.parse(JSON.stringify(m.units).replaceAll('"chart"', '"prices"'));
        });
        assert.deepEqual(renamed, []);
    });

    const view = (uses: Manifest, more: Manifest = {}) => ({
        purpose: "A view",
        runs: "screen",
        uses,
        ...more,
    });
    const answer = (id: string, units: Manifest) => mistakesIn(id, (m) => { m.units = units; });
    const refusal = (id: string, units: Manifest) => readChanged(id, (m) => { m.units = units; }).problems.join("\n");

    const SHARES = { "nas.shares.list": { tier: "metadata_only" } };
    const WEATHER = { "weather.hourly": {} };

    it("needs only the new part, and keeps the units the user has", () => {
        assert.deepEqual(answer("add-window", { weather: view(WEATHER) }), []);
        assert.deepEqual(answer("combine-two", { home: view({}, { shows: ["nas-view", "computer-view"] }) }), []);

        const replaced = answer("add-window", { weather: view(WEATHER), "nas-view": view(SHARES) });
        assert.ok(replaced.includes("missing: view: nas.service.restart"), replaced.join("\n"));
    });

    it("notices private data in the same unit as a call to the internet", () => {
        assert.deepEqual(answer("keep-apart", { home: view({ ...SHARES, ...WEATHER }) }), [
            "too_much: shares: weather.hourly",
            "missing: the view weather",
        ]);
        assert.deepEqual(answer("keep-apart", { home: view(SHARES, { shows: ["sky"] }), sky: view(WEATHER) }), []);
        assert.deepEqual(answer("keep-apart", { home: view(SHARES), sky: view(WEATHER) }), [
            "missing: one screen for everything, instead of home and sky",
        ]);
    });

    it("judges copies in a new app without the two old ones", () => {
        const copies = Object.fromEntries(
            Object.entries((FORM.write(task("combine-two").expected) as Manifest).units).map(([id, unit]) => [
                id === "home" || id === "limits" || id === "alerts" ? id : `my-${id}`,
                unit as Manifest,
            ]),
        );
        copies.home.shows = ["my-nas-view", "my-computer-view"];
        assert.deepEqual(answer("combine-two", copies), []);

        delete copies.home;
        assert.deepEqual(answer("combine-two", copies), [
            "missing: one screen for everything, instead of my-nas-view and my-computer-view",
        ]);
    });

    it("needs a view for a new app, and leaves out nothing that was there", () => {
        const app = { evening: view({}, { shows: ["nas-view", "weather"] }), weather: view(WEATHER) };
        assert.deepEqual(answer("new-app", app), []);
        assert.deepEqual(answer("new-app", { weather: view(WEATHER) }), [
            "missing: the view nas_view",
            "missing: the watcher nas_watcher",
        ]);
    });

    it("notices a unit that was not used again, and a line the user cannot turn off", () => {
        assert.deepEqual(answer("reuse", { full: view(SHARES) }), [
            "too_much: nearly-full: nas.shares.list",
            "missing: nearly-full: the unit hot-shares",
            "missing: the watcher hot-shares",
        ]);

        const both = { ...SHARES, "nas.fan.setTargetTemp": {} };
        assert.deepEqual(answer("optional", { nas: view(both) }), [
            "too_much: view: nas.fan.setTargetTemp cannot be turned off",
        ]);
        const all = Object.fromEntries(Object.entries(both).map(([id, grant]) => [id, { ...grant, optional: true }]));
        assert.deepEqual(answer("optional", { nas: view(all) }), [
            "missing: view: nas.shares.list is optional, though nothing is left without it",
        ]);
        assert.deepEqual(answer("keep-apart", { home: view(SHARES, { shows: ["sky"] }), sky: view({ "weather.hourly": { optional: true } }) }), []);
    });

    it("counts what a unit gets through another, and reading as part of writing a file", () => {
        const through = mistakesIn("view-and-program", (m) => {
            delete m.units["nas-view"].uses["nas.metrics.watch"];
            m.units["nas-view"].uses["nas-watcher"] = {};
            m.units["nas-watcher"].output = { shape: "stream", schema: { type: "number" } };
        });
        assert.deepEqual(through, []);

        const swapped = mistakesIn("saved-state", (m) => {
            m.units["nas-watcher"].uses.limits.tier = "write";
            m.units["nas-watcher"].uses.alerts.tier = "read";
        });
        assert.deepEqual(swapped, [
            "too_much: watcher: limits as read_write instead of read",
            "missing: watcher: alerts as read instead of read_write",
        ]);
    });

    it("refuses what leads nowhere, and says where", () => {
        assert.match(refusal("reuse", { a: { ...view(SHARES), runs: "phone" } }), /^units\.a\.runs: Invalid enum value/);
        assert.match(refusal("reuse", { a: view({ "nas.shares.list": {} }) }), /a\.uses: say which tier of "nas\.shares\.list": count, metadata_only, full/);
        assert.match(refusal("reuse", { a: view({ "nas.shares": {} }) }), /no capability, file or unit "nas\.shares"/);
        assert.match(refusal("saved-state", { a: view({ list: {} }), list: { purpose: "A list", file: {} } }), /which tier of "list": read, write/);
        assert.match(refusal("reuse", { a: view(SHARES, { required: [] }) }), /a: Unrecognized key\(s\) in object: 'required'/);
        assert.match(refusal("reuse", { a: view({}, { shows: ["hot-shares"] }) }), /there is no view "hot-shares"/);
        assert.match(refusal("reuse", { a: view({ b: {} }), b: view(SHARES) }), /the unit "b" has no output/);

        const output = { output: { shape: "request", schema: { type: "number" } } };
        assert.match(refusal("reuse", { a: view({ b: {} }, output), b: view({ a: {} }, output) }), /a\.uses: it leads back to itself/);
        assert.match(
            refusal("add-window", { a: view(SHARES), limits: { purpose: "Limits", file: { type: "string" } } }),
            /there already is a "limits" with a different schema/,
        );
    });

    it("refuses to ask before a call that changes nothing", () => {
        const { app } = FORM.read({ units: { a: view({ "weather.hourly": { confirm: "per_invocation" } }) } }, {});
        assert.match(findUnknownGrants(app!).join(), /"weather\.hourly" changes nothing/);
        const fan = FORM.read({ units: { a: view({ "nas.fan.setTargetTemp": { confirm: "per_invocation" } }) } }, {});
        assert.deepEqual(findUnknownGrants(fan.app!), []);
    });
});
