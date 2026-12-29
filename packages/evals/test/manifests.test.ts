import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    EXAMPLE,
    MANIFEST_FORMS,
    MANIFEST_TASKS,
    findLosses,
    findMistakes,
    findUnknownGrants,
    grade,
    type AppDescription,
} from "../dist/index.js";

type Manifest = Record<string, any>;

const task = (id: string) => MANIFEST_TASKS.find((t) => t.id === id)!;

/** The right manifest for a request, as JSON that shares no objects. */
function rightManifest(form: string, id: string): Manifest {
    return JSON.parse(JSON.stringify(MANIFEST_FORMS[form].write(task(id).expected)));
}

function mistakesIn(form: string, id: string, change: (manifest: Manifest) => void): string[] {
    const { current, saved } = task(id);
    const manifest = rightManifest(form, id);
    change(manifest);

    const { app, problems } = MANIFEST_FORMS[form].read(manifest, saved ?? {}, current?.app);
    assert.ok(app, problems.join("\n"));
    return grade(task(id), app).map((mistake) => `${mistake.kind}: ${mistake.text}`);
}

function problemsIn(form: string, id: string, change: (manifest: Manifest) => void): string {
    const manifest = rightManifest(form, id);
    change(manifest);
    return MANIFEST_FORMS[form].read(manifest, task(id).saved ?? {}, task(id).current?.app).problems.join("\n");
}

describe("manifest forms", () => {
    for (const [name, form] of Object.entries(MANIFEST_FORMS)) {
        it(`${name} can express every request, and is read back without mistakes`, () => {
            for (const request of MANIFEST_TASKS.filter((t) => !t.onlyIn || t.onlyIn === name)) {
                const { id, expected, saved, current } = request;
                const { app, problems } = form.read(form.write(expected), saved ?? {}, current?.app);
                assert.ok(app, `${id}: ${problems.join("\n")}`);
                assert.deepEqual(grade(request, app), [], id);
                assert.deepEqual(findUnknownGrants(app), [], id);
            }

            const example = form.read(form.write(EXAMPLE), {});
            assert.deepEqual(findMistakes(EXAMPLE, example.app as AppDescription), []);
        });

        it(`${name} refuses a key it does not have`, () => {
            const problems = problemsIn(name, "view-and-program", (manifest) => {
                manifest.extra = true;
            });
            assert.match(problems, /extra/);
        });
    }

    it("explains a form with the schema that judges it", () => {
        for (const [name, key] of [["used_by_zod", "used_by: z.array"], ["units", "runs: z.enum"]]) {
            const source = MANIFEST_FORMS[name].schema!;
            assert.ok(source.startsWith(name === "units" ? "/**" : "const UsedByManifest = z"), source.slice(0, 80));
            assert.ok(source.endsWith(".strict();") && source.includes(key), source.slice(-80));
        }
    });

    it("refuses names that lead nowhere", () => {
        const unlisted = problemsIn("split", "view-and-program", (m) => m.capabilities.pop());
        assert.match(unlisted, /components\.view: "nas\.service\.restart" is not in capabilities/);

        const nobody = problemsIn("used_by", "view-and-program", (m) => m.capabilities[0].used_by.push("window"));
        assert.match(nobody, /used by "window", which is not a component here\. Components: view, watcher/);

        const unconnected = problemsIn("nested", "two-pairs", (m) => {
            m.apps.nas.state = { limits: "bounds" };
        });
        assert.match(unconnected, /"bounds" is not in the state of the outer application/);
    });

    it("refuses to connect documents with different schemas, but allows other descriptions", () => {
        const different = problemsIn("nested", "two-pairs", (m) => {
            m.apps.nas.manifest.state.limits.schema.properties.tempC = { type: "string" };
        });
        assert.match(different, /different schemas/);

        const described = mistakesIn("nested", "two-pairs", (m) => {
            m.apps.nas.manifest.state.limits.schema.description = "When to warn";
        });
        assert.deepEqual(described, []);
    });

    it("reads an inner application that refers to a saved one", () => {
        const useSaved = (m: Manifest) => {
            m.apps.nas = { from: { app: "nas", revision: 4 }, state: { limits: "limits" } };
            m.apps.computer = { from: { app: "computer", revision: 2 }, state: { limits: "limits" } };
        };
        assert.deepEqual(mistakesIn("nested", "combine-two", useSaved), []);

        const old = problemsIn("nested", "combine-two", (m) => {
            useSaved(m);
            m.apps.nas.from.revision = 3;
        });
        assert.match(old, /no other app "nas" with revision 3\. Other apps: nas revision 4, computer revision 2/);
    });
});

describe("mistakes in what a manifest asks for", () => {
    it("tells too much access from too little", () => {
        const mistakes = mistakesIn("used_by", "saved-state", (m) => {
            const grant = (id: string) => m.capabilities.find((c: { id: string }) => c.id === id);
            grant("nas.fan.setTargetTemp").used_by.push("watcher");
            grant("nas.shares.list").tier = "full";
            grant("nas.metrics.watch").used_by = ["view"];
            delete grant("nas.service.restart").confirm;
            m.state.limits.used_by.watcher = "read_write";
            m.state.alerts.used_by.watcher = "read";
        });

        assert.deepEqual(mistakes.sort(), [
            "missing: watcher: alerts as read instead of read_write",
            "missing: watcher: nas.metrics.watch",
            "too_much: view: nas.service.restart does not ask first",
            "too_much: view: nas.shares.list at full instead of metadata_only",
            "too_much: watcher: limits as read_write instead of read",
            "too_much: watcher: nas.fan.setTargetTemp",
            "too_much: watcher: nas.shares.list at full instead of metadata_only",
        ]);
    });

    it("notices a grant that nothing uses, and a program that has to ask", () => {
        const unused = mistakesIn("split", "view-and-program", (m) => {
            m.capabilities.push({ id: "nas.files.read", tier: "full" });
        });
        assert.deepEqual(unused, ["too_much: nas.files.read, which nothing uses"]);

        const asks = mistakesIn("split", "view-and-program", (m) => {
            m.capabilities[0].confirm = "per_invocation";
        });
        assert.deepEqual(asks, ["missing: watcher: nas.shares.list asks first, which a program cannot do"]);
    });

    it("notices a document that inner applications do not share", () => {
        const mistakes = mistakesIn("nested", "two-pairs", (m) => {
            delete m.apps.computer.state;
        });
        assert.deepEqual(mistakes, ["missing: limits is saved 2 times instead of shared"]);
    });

    it("notices an update that would start again without the saved data", () => {
        const { current, expected } = task("add-window");
        for (const [name, form] of Object.entries(MANIFEST_FORMS)) {
            const { app } = form.read(form.write(expected), {}, current!.app);
            assert.deepEqual(findLosses(current!.app, app!), [], name);
        }

        const wrapped = MANIFEST_FORMS.nested.read(
            { ...rightManifest("nested", "add-window"), id: "home", state: {}, capabilities: [], components: {}, apps: {
                nas: { manifest: MANIFEST_FORMS.nested.write(current!.app) },
            } },
            {},
        );
        const losses = findLosses(current!.app, wrapped.app!).map((loss) => loss.text);
        assert.equal(losses.length, 5);
        assert.match(losses[0], /the id is now home/);
        assert.match(losses[3], /limits was moved or renamed/);
    });

    it("compares parts by what they do, whatever they are called", () => {
        const renamed = mistakesIn("split", "three-windows", (m) => {
            m.components = { a: m.components.chart, b: m.components.tickers, c: m.components.trades };
        });
        assert.deepEqual(renamed, []);
    });
});

describe("units", () => {
    const view = (uses: Manifest, more: Manifest = {}) => ({
        purpose: "A view",
        runs: "screen",
        uses,
        required: Object.keys(uses),
        ...more,
    });
    const answer = (id: string, units: Manifest) => mistakesIn("units", id, (m) => { m.units = units; });
    const refusal = (id: string, units: Manifest) => problemsIn("units", id, (m) => { m.units = units; });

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

    it("judges copies in a new app without the two old ones, as in the other forms", () => {
        const copies = Object.fromEntries(
            Object.entries(rightManifest("units", "combine-two").units).map(([id, unit]) => [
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

    it("notices a unit that was not used again, and a line the user cannot decline", () => {
        assert.deepEqual(answer("reuse", { full: view(SHARES) }), [
            "too_much: nearly-full: nas.shares.list",
            "missing: nearly-full: the unit hot-shares",
            "missing: the watcher hot-shares",
        ]);

        const both = { ...SHARES, "nas.fan.setTargetTemp": {} };
        assert.deepEqual(answer("optional", { nas: view(both) }), [
            "too_much: view: nas.fan.setTargetTemp cannot be declined",
        ]);
        assert.deepEqual(answer("optional", { nas: view(both, { required: [] }) }), [
            "missing: view: nas.shares.list is not required",
        ]);
    });

    it("counts what a unit gets through another, and reading as part of writing a file", () => {
        const through = mistakesIn("units", "view-and-program", (m) => {
            delete m.units["nas-view"].uses["nas.metrics.watch"];
            m.units["nas-view"].uses["nas-watcher"] = {};
            m.units["nas-view"].required = [];
            m.units["nas-watcher"].output = { shape: "stream", schema: { type: "number" } };
        });
        assert.deepEqual(through, []);

        const swapped = mistakesIn("units", "saved-state", (m) => {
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
        assert.match(refusal("reuse", { a: view(SHARES, { required: ["fan"] }) }), /a\.required: "fan" is not in uses/);
        assert.match(refusal("reuse", { a: view({}, { shows: ["hot-shares"] }) }), /there is no view "hot-shares"/);
        assert.match(refusal("reuse", { a: view({ b: {} }), b: view(SHARES) }), /the unit "b" has no output/);

        const output = { output: { shape: "request", schema: { type: "number" } } };
        assert.match(refusal("reuse", { a: view({ b: {} }, output), b: view({ a: {} }, output) }), /a\.uses: it leads back to itself/);
        assert.match(
            refusal("add-window", { a: view(SHARES), limits: { purpose: "Limits", file: { type: "string" } } }),
            /there already is a "limits" with a different schema/,
        );
    });

    it("refuses to ask before a call that changes nothing, in every form", () => {
        const { app } = MANIFEST_FORMS.units.read({ units: { a: view({ "weather.hourly": { confirm: "per_invocation" } }) } }, {});
        assert.match(findUnknownGrants(app!).join(), /"weather\.hourly" changes nothing/);
        const fan = MANIFEST_FORMS.units.read({ units: { a: view({ "nas.fan.setTargetTemp": { confirm: "per_invocation" } }) } }, {});
        assert.deepEqual(findUnknownGrants(fan.app!), []);
    });
});
