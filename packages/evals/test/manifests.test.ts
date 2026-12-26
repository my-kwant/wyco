import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    EXAMPLE,
    MANIFEST_FORMS,
    MANIFEST_TASKS,
    findLosses,
    findMistakes,
    findUnknownGrants,
    type AppDescription,
} from "../dist/index.js";

type Manifest = Record<string, any>;

const task = (id: string) => MANIFEST_TASKS.find((t) => t.id === id)!;

/** The right manifest for a request, as JSON that shares no objects. */
function rightManifest(form: string, id: string): Manifest {
    return JSON.parse(JSON.stringify(MANIFEST_FORMS[form].write(task(id).expected)));
}

function mistakesIn(form: string, id: string, change: (manifest: Manifest) => void): string[] {
    const { expected, saved } = task(id);
    const manifest = rightManifest(form, id);
    change(manifest);

    const { app, problems } = MANIFEST_FORMS[form].read(manifest, saved ?? {});
    assert.ok(app, problems.join("\n"));
    return findMistakes(expected, app).map((mistake) => `${mistake.kind}: ${mistake.text}`);
}

function problemsIn(form: string, id: string, change: (manifest: Manifest) => void): string {
    const manifest = rightManifest(form, id);
    change(manifest);
    return MANIFEST_FORMS[form].read(manifest, task(id).saved ?? {}).problems.join("\n");
}

describe("manifest forms", () => {
    for (const [name, form] of Object.entries(MANIFEST_FORMS)) {
        it(`${name} can express every request, and is read back without mistakes`, () => {
            for (const { id, expected, saved } of MANIFEST_TASKS) {
                const { app, problems } = form.read(form.write(expected), saved ?? {});
                assert.ok(app, `${id}: ${problems.join("\n")}`);
                assert.deepEqual(findMistakes(expected, app), [], id);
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
            const { app } = form.read(form.write(expected), {});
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
