import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { DiskUnitStore, SubmissionQueue, WycoGate, type Attempt } from "../../dist/exports.js";
import { program, view } from "../helpers.ts";

const AGENT = { actor: "agent", actor_id: "test" } as const;

const TEXT = { type: "object", properties: { text: { type: "string" } }, required: ["text"] };
const WATCH = program({}, { output: { shape: "stream", schema: TEXT } });
/** The same with more access, so that the user has to decide. */
const WIDER = program({ "t.read": {} }, { output: { shape: "stream", schema: TEXT } });
const TITLED = { type: "object", properties: { title: { type: "string" } }, required: ["title"] };

const sends = (value: string) => `import { of } from "rxjs";\nexport default () => of({ text: ${value} });`;
const shows = (field: string) => `import { useEffect, useState } from "react";
import { watch } from "@wyco/units";
export default function V() {
    const [text, show] = useState("");
    useEffect(() => { const s = watch().subscribe((v) => show(v.${field})); return () => s.unsubscribe(); }, []);
    return <p>{text}</p>;
}`;
const change = (find: string, put: string) => `<<<<<<< SEARCH\n${find}\n=======\n${put}\n>>>>>>> REPLACE`;

function setup(stateDir?: string) {
    const gate = new WycoGate({ store: stateDir === undefined ? undefined : new DiskUnitStore(stateDir) });
    gate.registry.register(
        {
            id: "t.read",
            server_id: "t",
            description: "Read it",
            shape: "request",
            labels: ["sensitive"],
            input_schema: { type: "object", properties: {} },
            output_schema: TEXT,
            tiers: { full: { reduce: "full" } },
            tier_order: ["full"],
            attested: true,
        },
        async () => ({ text: "" }),
    );
    const queue = new SubmissionQueue(gate);
    const tryOut = async (attempt: Attempt, unitId = "watch") => {
        const answer = await queue.tryOut(unitId, attempt);
        return { ...answer, problems: answer.diagnostics?.join("\n") ?? "" };
    };
    const submit = async (...unitIds: string[]) => (await queue.submit(AGENT, unitIds)).response;
    const unit = (id = "watch") => gate.getUnit(id)!;
    return { gate, queue, tryOut, submit, unit };
}

/** With a program that the user has allowed. */
async function inUse(stateDir?: string) {
    const world = setup(stateDir);
    world.gate.planUnits({ units: { watch: WATCH } });
    await world.tryOut({ source: sends(`"one"`) });
    await world.submit("watch");
    world.gate.approveUnit("watch");
    return world;
}

function folder(t: TestContext): string {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "wyco-drafts-"));
    t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
    return stateDir;
}

describe("A draft", () => {
    it("asks the user nothing and changes nothing of theirs until it is submitted", async () => {
        const { gate, tryOut, submit, unit } = await inUse();
        const before = gate.reviewOf(unit().id).digest;

        assert.equal((await tryOut({ source: sends(`"two"`) })).ok, true);
        assert.deepEqual([unit().active!.code.source, unit().waiting], [sends(`"one"`), null]);
        gate.planUnits({ units: { watch: WIDER } });
        assert.equal((await tryOut({ source: sends(`"three"`) })).ok, true);
        assert.deepEqual([unit().active!.code.source, unit().waiting], [sends(`"one"`), null]);
        assert.equal(gate.reviewOf(unit().id).digest, before);

        const { units } = await submit("watch");
        assert.equal(units.watch!.update, "awaiting_approval");
        assert.equal(unit().waiting!.revision.code.source, sends(`"three"`));
        assert.equal(unit().draft, null);
    });

    it("keeps code that doesn't work, and edits go on from it", async () => {
        const { gate, tryOut, unit } = await inUse();
        const [, body] = sends(`"one"`).split("\n");
        const wrong = await tryOut({ edits: change(body!, "const n: string = 2;\nexport default () => of({ text: n });") });
        // With the line, because an agent that edits a part can't count them
        assert.match(wrong.problems, /unit\.ts:2:7 TS2322: .*\n    in: const n: string = 2;$/);

        const recalled = gate.getUnitForRecall("watch")!;
        assert.match(recalled.source!, /const n: string = 2/);
        assert.deepEqual([recalled.draft, recalled.submitted_source], [true, sends(`"one"`)]);

        assert.equal((await tryOut({ edits: change("const n: string = 2;", `const n = "two";`) })).ok, true);
        assert.match(unit().latest.source!, /const n = "two"/);
    });

    it("stays as it is when an edit can't be made", async () => {
        const { tryOut, unit } = await inUse();
        await tryOut({ source: sends("1") });
        assert.match((await tryOut({ edits: change("nothing like it", "") })).problems, /None of the edits was made/);
        assert.equal(unit().draft!.source, sends("1"));
    });

    it("needs code, and either all of it or edits", async () => {
        const { gate, tryOut, submit } = setup();
        gate.planUnits({ units: { watch: WATCH } });
        assert.match((await tryOut({})).problems, /no code yet/);
        assert.match((await tryOut({ edits: change("a", "b") })).problems, /no code yet that edits could change/);
        assert.match((await tryOut({ source: sends("1"), edits: "" })).problems, /either source or edits/);
        assert.match((await submit("watch")).diagnostics!.watch!.join(), /no code yet/);
    });

    it("isn't begun by an agent that only looks", async () => {
        const { gate, tryOut, unit } = await inUse();
        const looked = await tryOut({});
        assert.deepEqual([looked.ok, looked.drafts, unit().draft], [true, undefined, null]);
        gate.planUnits({ units: { watch: WATCH } });
        assert.equal(unit().draft, null, "nor by a plan that changes nothing");
    });

    it("says only the first errors if one mistake causes many", async () => {
        const { tryOut } = await inUse();
        // All on one line, as from an agent that escaped its line breaks twice
        const { diagnostics } = await tryOut({ source: sends(`"a"`).replace("\n", "\\n".repeat(200)) });
        assert.equal(diagnostics!.length, 11);
        assert.match(diagnostics!.at(-1)!, /^There are \d+ more/);
    });

    it("gives the view the input that the agent last tried, and not before it is submitted", async () => {
        const { gate, tryOut, submit, unit } = setup();
        const input = { type: "object", properties: { text: { type: "string" } }, required: ["text"] };
        gate.planUnits({ units: { card: view({}, { input }) } });
        await tryOut({ source: "export default (p: Input) => <p>{p.text}</p>;", input: { text: "First" } }, "card");
        await tryOut({ input: { text: "Second" } }, "card");
        assert.deepEqual(unit("card").input, {});
        await submit("card");
        assert.deepEqual(unit("card").input, { text: "Second" });

        gate.approveUnit("card");
        await tryOut({ source: "export default (p: Input) => <b>{p.text}</b>;" }, "card");
        await submit("card");
        assert.deepEqual(unit("card").input, { text: "Second" }, "stays if none was sent");
    });
});

describe("Drafts that use each other", () => {
    it("are tried one by one, and say what the user would get together", async () => {
        const { gate, tryOut, submit } = setup();
        gate.planUnits({ units: { watch: WATCH, board: view({ watch: {} }), other: WATCH } });
        // Before there is any code of the program
        const board = await tryOut({ source: shows("text") }, "board");
        assert.deepEqual([board.ok, board.drafts, board.without_code], [true, ["watch", "board"], ["watch"]]);
        const watch = await tryOut({ source: sends(`"one"`) });
        assert.deepEqual([watch.ok, watch.drafts, watch.without_code], [true, ["watch", "board"], undefined]);

        const alone = await submit("board");
        assert.match(alone.diagnostics!.board!.join(), /uses "watch", which the user doesn't have yet\. Submit them together/);
        assert.deepEqual(gate.updatesWith("board"), []);

        assert.equal((await submit("board", "watch")).ok, true);
        assert.deepEqual(gate.updatesWith("board"), ["watch", "board"]);
    });

    it("say why one that worked doesn't fit without the other", async () => {
        const { gate, tryOut, submit, unit } = await inUse();
        gate.planUnits({ units: { board: view({ watch: {} }) } });
        gate.planUnits({ units: { watch: program({}, { output: { shape: "stream", schema: TITLED } }) } });
        assert.equal((await tryOut({ source: shows("title") }, "board")).ok, true);

        const { diagnostics } = await submit("board");
        const [advice, ...errors] = diagnostics!.board!;
        assert.match(advice!, /^You have changed "watch" too, which it uses\. Submit them together/);
        assert.match(errors.join(), /'title' does not exist/);
        assert.equal(unit("board").draft!.source, shows("title"), "the draft is still there");
    });
});

describe("Submitting", () => {
    it("makes no new update if nothing has changed", async () => {
        const { tryOut, submit, unit } = await inUse();
        const { id } = unit().active!;
        assert.deepEqual(await submit("watch"), { ok: true, units: { watch: { update: "active" } } });
        assert.equal(unit().active!.id, id);

        await tryOut({ source: sends(`"two"`) });
        assert.equal((await submit("watch", "watch")).units.watch!.update, "active");
        assert.equal(unit().active!.code.source, sends(`"two"`));
    });

    it("leaves what the agent has planned meanwhile in the draft", async () => {
        const { gate, queue, tryOut, unit } = await inUse();
        await tryOut({ source: sends(`"two"`) });
        const submitting = queue.submit(AGENT, ["watch"]);
        await new Promise((resolve) => setTimeout(resolve, 5));
        gate.planUnits({ units: { watch: WIDER } });
        assert.equal((await submitting).response.ok, true);
        assert.deepEqual(unit().active!.manifest.uses, {});
        assert.deepEqual(Object.keys(unit().draft!.manifest.uses), ["t.read"]);
    });
});

describe("What the user declined", () => {
    it("is gone from the draft if there is a version in use", async () => {
        const { gate, tryOut, submit, unit } = await inUse();
        gate.planUnits({ units: { watch: WIDER } });
        await tryOut({ source: sends(`"two"`) });
        await submit("watch");
        await tryOut({ source: sends("3") });
        gate.declineUpdate("watch");
        assert.equal(unit().draft, null);
        assert.deepEqual(unit().latest, { manifest: unit().active!.manifest, source: sends(`"one"`) });
    });

    it("is the draft again if that is all there is", async () => {
        const { gate, tryOut, submit, unit } = setup();
        gate.planUnits({ units: { watch: WATCH } });
        await tryOut({ source: sends(`"one"`) });
        await submit("watch");
        gate.declineUpdate("watch");
        assert.equal(unit().draft!.source, sends(`"one"`));
        assert.equal((await submit("watch")).units.watch!.update, "awaiting_approval");
    });
});

describe("After a restart", () => {
    it("the draft is still there, also if it doesn't work", async (t) => {
        const stateDir = folder(t);
        const { tryOut, unit } = await inUse(stateDir);
        await tryOut({ source: sends("1"), sample_data: {} });

        const later = setup(stateDir);
        later.gate.hydrateFromStore();
        assert.deepEqual(later.unit().draft, unit().draft);
        assert.equal(later.unit().active!.code.source, sends(`"one"`));
        assert.equal((await later.tryOut({ edits: change(`export default () => of({ text: 1 });`, `export default () => of({ text: "2" });`) })).ok, true);
    });

    it("a unit from before drafts has one only if something was left to submit", async (t) => {
        const stateDir = folder(t);
        const { gate } = await inUse(stateDir);
        gate.planUnits({ units: { idea: WIDER } });
        const rewrite = (id: string, manifest: object, source?: string) => {
            const file = path.join(stateDir, "units", id, "unit.json");
            const { draft: _, ...saved } = JSON.parse(fs.readFileSync(file, "utf8"));
            fs.writeFileSync(file, JSON.stringify({ ...saved, plannedManifest: manifest, source }));
        };
        rewrite("watch", WATCH, sends(`"one"`));
        rewrite("idea", WIDER);

        const later = setup(stateDir);
        later.gate.hydrateFromStore();
        assert.equal(later.unit().draft, null);
        assert.deepEqual(later.unit("idea").draft, { manifest: WIDER });

        rewrite("watch", WATCH, sends(`"two"`));
        const last = setup(stateDir);
        last.gate.hydrateFromStore();
        assert.equal(last.unit().draft!.source, sends(`"two"`));
    });
});
