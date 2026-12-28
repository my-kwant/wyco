import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { COMPONENT_NAMES, type ApplicationManifest } from "@wyco/core";
import {
    DiskAppStore,
    ProgramRunner,
    RevisionStore,
    WorkerSupervisor,
    WycoGate,
    type SlotProvider,
} from "../../dist/exports.js";

const APP_ID = "app_slot";
const READ = "notes.list";

interface Version {
    view?: string;
    watcher?: string;
    /** Capabilities, by the component that may use them. */
    viewReads?: boolean;
    watcherReads?: boolean;
}

function manifestOf({ viewReads, watcherReads }: Version): ApplicationManifest {
    const readers = COMPONENT_NAMES.filter((name) => (name === "view" ? viewReads : watcherReads));
    return {
        id: APP_ID,
        name: "Slot",
        version: "1.0.0",
        purpose: "Follow a slot",
        capabilities: readers.length > 0 ? [{ id: READ, tier: "full", used_by: readers }] : [],
        components: {
            view: {
                entry: "view.tsx",
                runtime: "browser_iframe",
            },
            watcher: {
                entry: "watcher.ts",
                runtime: "deno_worker",
                output_schema: { type: "object", properties: {}, additionalProperties: false },
            },
        },
    };
}

function setup(t: TestContext) {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-slots-"));
    t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

    const gate = new WycoGate({ store: new DiskAppStore(stateDir) });
    gate.registry.register(
        {
            id: READ,
            server_id: "notes",
            description: "List notes",
            shape: "request",
            labels: ["sensitive"],
            effect: "none",
            input_schema: { type: "object", properties: {} },
            output_schema: { type: "array", items: { type: "string" } },
            tiers: { full: { reduce: "full" } },
            tier_order: ["full"],
            attested: true,
        },
        async () => [],
    );

    const submit = (version: Version) => {
        const manifest = manifestOf(version);
        gate.planApp(manifest);
        const { view = "view", watcher = "watcher" } = version;
        return gate.submitUpdate(APP_ID, {
            parentId: gate.getApp(APP_ID)!.active?.id ?? null,
            manifest,
            files: {
                view: { source: view, bundle: view },
                watcher: { source: watcher, bundle: watcher },
            },
        });
    };
    const install = (version: Version = {}): SlotProvider => {
        submit(version);
        gate.approveApp(APP_ID);
        return gate.getApp(APP_ID)!.slot;
    };
    return { stateDir, gate, submit, install };
}

describe("App slots (M7)", () => {
    it("emits a saved update as waiting, and as active only once it is allowed", (t) => {
        const { gate, submit, install } = setup(t);
        const slot = install();
        const first = slot.active!.id;

        const active: Array<string | undefined> = [];
        const waiting: Array<string | undefined> = [];
        slot.active$.subscribe((revision) => active.push(revision?.id));
        slot.waiting$.subscribe((update) => waiting.push(update?.revision.id));
        assert.deepEqual([active, waiting], [[first], [undefined]]);

        const second = submit({ viewReads: true }).revision.id;
        assert.deepEqual([active, waiting], [[first], [undefined, second]]);

        gate.approveApp(APP_ID);
        assert.deepEqual([active, waiting], [[first, second], [undefined, second, undefined]]);

        const third = submit({ view: "new view", viewReads: true }).revision.id;
        assert.deepEqual(active, [first, second, third]);
    });

    it("emits nothing as active when an update is declined or cannot be activated", (t) => {
        const { stateDir, gate, submit, install } = setup(t);
        const slot = install();
        const active: unknown[] = [];
        slot.active$.subscribe((revision) => active.push(revision?.id));

        submit({ viewReads: true });
        gate.declineUpdate(APP_ID);
        assert.equal(slot.waiting, null);

        const damaged = submit({ viewReads: true }).revision.id;
        const file = path.join(stateDir, "apps", APP_ID, "revisions", damaged, "view.component.json");
        fs.writeFileSync(file, "{}");
        assert.throws(() => gate.approveApp(APP_ID));
        assert.equal(active.length, 1);
    });

    it("saves a change before anyone hears of it, and never shows half of one", (t) => {
        const { stateDir, gate, submit, install } = setup(t);
        const slot = install();
        const seen: unknown[] = [];
        slot.active$.subscribe((revision) => {
            const saved = new RevisionStore(stateDir).installation(APP_ID)!;
            seen.push([saved.active_revision === revision?.id, slot.waiting]);
        });

        submit({ viewReads: true });
        gate.approveApp(APP_ID);
        assert.deepEqual(seen, [[true, null], [true, null]]);
    });

    it("follows one component, and stays quiet when only the others change", (t) => {
        const { gate, submit, install } = setup(t);
        const slot = install();
        const changes = { view: -1, watcher: -1 };
        slot.component$("view").subscribe(() => changes.view++);
        slot.component$("watcher").subscribe(() => changes.watcher++);

        submit({ view: "new view" });
        assert.deepEqual(changes, { view: 1, watcher: 0 });

        submit({ view: "new view", watcher: "new watcher" });
        assert.deepEqual(changes, { view: 1, watcher: 1 });

        // More access for the view alone
        submit({ view: "new view", watcher: "new watcher", viewReads: true });
        gate.approveApp(APP_ID);
        assert.deepEqual(changes, { view: 2, watcher: 1 });
    });

    it("announces the apps there are, then each new one", (t) => {
        const { stateDir, gate, install } = setup(t);
        install();

        const restarted = new WycoGate({ store: new DiskAppStore(stateDir) });
        restarted.registry.register(gate.registry.get(READ)!.descriptor, async () => []);
        restarted.hydrateFromStore();
        const seen: string[] = [];
        restarted.slots$.subscribe((slot) => seen.push(slot.appId));
        restarted.planApp({ ...manifestOf({}), id: "app_other" });
        restarted.planApp({ ...manifestOf({}), id: "app_other", version: "1.0.1" });

        assert.deepEqual(seen, [APP_ID, "app_other"]);
        assert.ok(restarted.getApp(APP_ID)!.slot.active);
    });
});

/** Records what a program runner asks for. A program takes a moment to stop, like a real one. */
class FakeSupervisor {
    readonly log: string[] = [];
    /** What the program sent, for views that open later. */
    sent: string[] = [];
    private readonly running = new Set<string>();

    isRunning(appId: string): boolean {
        return this.running.has(appId);
    }

    startWatcher(appId: string, bundle: string): void {
        assert.ok(!this.running.has(appId), "started while the old one was still running");
        this.running.add(appId);
        this.log.push(`start ${bundle}`);
    }

    async stopWatcher(appId: string): Promise<void> {
        await new Promise((resolve) => setTimeout(resolve, 5));
        if (this.running.delete(appId)) {
            this.log.push("stop");
        }
    }

    forgetEmissions(): void {
        this.sent = [];
    }
}

describe("Programs follow their slot (M7)", () => {
    function runner(gate: WycoGate) {
        const supervisor = new FakeSupervisor();
        const programs = new ProgramRunner(gate, supervisor as unknown as WorkerSupervisor, async (appId) => {
            const slot = gate.getApp(appId)!.slot;
            const component = slot.component("watcher");
            const bundle = slot.active?.files.watcher?.bundle;
            await nextTurn();
            return component && bundle ? { key: component.key, bundle } : null;
        });
        return { supervisor, programs };
    }

    it("restarts on a change to the program, and not on others", async (t) => {
        const { gate, submit, install } = setup(t);
        const { supervisor, programs } = runner(gate);
        install({ watcher: "one" });
        await programs.start(APP_ID);

        submit({ watcher: "one", view: "new view" });
        submit({ watcher: "two", view: "new view" });
        await programs.stop(APP_ID);
        assert.deepEqual(supervisor.log, ["start one", "stop", "start two", "stop"]);
    });

    it("restarts once for several quick updates, on the latest", async (t) => {
        const { gate, submit, install } = setup(t);
        const { supervisor, programs } = runner(gate);
        install({ watcher: "one" });
        await programs.start(APP_ID);

        submit({ watcher: "two" });
        submit({ watcher: "three" });
        submit({ watcher: "four" });
        await programs.stop(APP_ID);
        assert.deepEqual(supervisor.log, ["start one", "stop", "start four", "stop"]);
    });

    it("never starts a program that is not running, or that the user stops during an update", async (t) => {
        const { gate, submit, install } = setup(t);
        const { supervisor, programs } = runner(gate);
        install({ watcher: "one" });
        submit({ watcher: "two" });
        await programs.stop(APP_ID);
        assert.deepEqual(supervisor.log, []);

        await programs.start(APP_ID);
        submit({ watcher: "three" });
        await programs.stop(APP_ID);
        assert.equal(supervisor.isRunning(APP_ID), false);
        assert.equal(supervisor.log.at(-1), "stop");
    });

    it("forgets what the old program sent as soon as it is replaced, running or not", async (t) => {
        const { gate, submit, install } = setup(t);
        const { supervisor, programs } = runner(gate);
        install({ watcher: "one" });
        await programs.start(APP_ID);

        supervisor.sent = ["from one"];
        submit({ watcher: "one", view: "new view" });
        assert.deepEqual(supervisor.sent, ["from one"]);
        submit({ watcher: "two", view: "new view" });
        assert.deepEqual(supervisor.sent, []);

        await programs.stop(APP_ID);
        supervisor.sent = ["from two"];
        submit({ watcher: "three", view: "new view" });
        assert.deepEqual(supervisor.sent, []);
    });

    it("does not lose track of a new program when the old one is slow to stop", async (t) => {
        const { stateDir, gate, install } = setup(t);
        install();
        const stubborn = path.join(stateDir, "stubborn");
        fs.writeFileSync(stubborn, '#!/bin/sh\ntrap "" TERM\nexec sleep 5\n', { mode: 0o755 });

        const supervisor = new WorkerSupervisor(gate, stubborn);
        t.after(() => supervisor.shutdown());
        supervisor.startWatcher(APP_ID, "");
        await new Promise((resolve) => setTimeout(resolve, 100));
        await supervisor.stopWatcher(APP_ID);
        supervisor.startWatcher(APP_ID, "");

        // Long enough for the old one to be gone
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.equal(supervisor.isRunning(APP_ID), true);
        assert.equal(gate.getApp(APP_ID)!.lifecycle, "running");
    });
});
