import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SubmissionQueue, WycoGate, applyEdits } from "../../dist/exports.js";
import { program, view } from "../helpers.ts";

const AGENT = { actor: "agent" as const, actor_id: "test" };

const block = (find: string, put: string) => `<<<<<<< SEARCH\n${find}\n=======\n${put}\n>>>>>>> REPLACE`;

const CODE = `function one() {
    return 1;
}

function two() {
    return 2;
}`;

/** The code after the edits, or what the agent is told. */
function edit(text: string, code = CODE): string {
    const result = applyEdits(code, text);
    return "source" in result ? result.source : result.problems.join("\n");
}

describe("Edits to code", () => {
    it("change, add and remove whole lines, one edit after the other", () => {
        const text = [
            "First the number:",
            block("    return 2;", "    const two = 2;\n    return two;"),
            block("    return two;", "    return two + 0;"),
            block("function one() {\n    return 1;\n}\n", ""),
        ].join("\n");
        assert.equal(edit(text), "\nfunction two() {\n    const two = 2;\n    return two + 0;\n}");
    });

    it("don't mind spaces at the end of a line, or Windows line ends", () => {
        assert.match(edit(block("    return 1;  ", "    return 5;").replaceAll("\n", "\r\n")), /return 5;\n}/);
        assert.match(edit(block("    return 1;", "    return 5;"), CODE.replaceAll("\n", "\r\n")), /return 5;\n}/);
    });

    it("may add a line that looks like a divider", () => {
        assert.match(edit(block("    return 1;", "/*\n=======\n*/")), /\/\*\n=======\n\*\//);
    });

    it("are refused with what to look at, and then none of them is made", () => {
        const fine = block("    return 1;", "    return 5;");
        for (const [text, expected] of [
            [block("    return 3;", ""), /^Edit 1: this line is not in the code: return 3;\nNone of the edits was made\.$/],
            [`${fine}\n${block("return 2;", "")}`, /^Edit 2: .* from line 6, but indented differently/],
            [block("}", ""), /2 times, at lines 3, 7/],
            [block("function one() {\nfunction two() {", ""), /not directly after one another/],
            [block("", "x"), /searches for nothing/],
            [fine.replace(">>>>>>> REPLACE", ""), /one is not complete[\s\S]*<<<<<<< SEARCH/],
            [`${fine.replace(">>>>>>> REPLACE", "")}\n${fine}`, /one is not complete/],
            ["return 5;", /there are none/],
        ] as const) {
            assert.match(edit(text), expected);
        }
    });
});

describe("Code that was refused", () => {
    const sends = (value: string) => `import { of } from "rxjs";\nexport default () => of({ text: ${value} });`;
    const TEXT = { type: "object", properties: { text: { type: "string" } }, required: ["text"] };
    const WATCH = program({}, { output: { shape: "stream" as const, schema: TEXT } });

    function setup() {
        const gate = new WycoGate();
        gate.registry.register(
            {
                id: "t.read",
                server_id: "t",
                description: "Read it",
                shape: "request",
                labels: ["sensitive"],
                effect: "none",
                input_schema: { type: "object", properties: {} },
                output_schema: TEXT,
                tiers: { full: { reduce: "full" } },
                tier_order: ["full"],
                attested: true,
            },
            async () => ({ text: "" }),
        );
        const queue = new SubmissionQueue(gate);
        gate.planUnits({ units: { watch: WATCH } });
        const send = async (code: object, unitId = "watch") => {
            const { response } = await queue.submit(AGENT, { [unitId]: code });
            return { ...response, problems: response.diagnostics?.[unitId]?.join("\n") ?? "" };
        };
        return { gate, queue, send };
    }

    it("is kept beside the code that works, and edits go on from it", async () => {
        const { gate, send } = setup();
        assert.equal((await send({ source: sends('"one"') })).ok, true);

        const refused = await send({ edits: block(sends('"one"').split("\n")[1]!, "const n: string = 2;\nexport default () => of({ text: n });") });
        assert.deepEqual([refused.ok, refused.kept], [false, true]);
        // With the line, because an agent that edits a part can't count them
        assert.match(refused.problems, /unit\.ts:2:7 TS2322: .*\n    in: const n: string = 2;$/);
        assert.equal(gate.getUnit("watch")!.source, sends('"one"'));
        const recall = gate.getUnitForRecall("watch")!;
        assert.match(recall.source!, /const n: string = 2/);
        assert.deepEqual([recall.refused, recall.accepted_source], [true, sends('"one"')]);

        assert.equal((await send({ edits: block("const n: string = 2;", 'const n = "two";') })).ok, true);
        assert.match(gate.getUnit("watch")!.source!, /const n = "two"/);
        assert.ok(!("refused" in gate.getUnitForRecall("watch")!));
    });

    it("stays as it is when an edit can't be made", async () => {
        const { gate, send } = setup();
        await send({ source: sends("1") });
        const { kept, problems } = await send({ edits: block("nothing like it", "") });
        assert.deepEqual([kept, gate.getUnit("watch")!.refused], [undefined, sends("1")]);
        assert.match(problems, /None of the edits was made/);
    });

    it("can be sent again as it is, with what was missing", async () => {
        const { gate, queue, send } = setup();
        const BOARD = view({ watch: {} });
        const board = `import { watch } from "@wyco/units";\nimport { useEffect, useState } from "react";
export default function V() {
    const [text, show] = useState("");
    useEffect(() => { const s = watch().subscribe((v) => show(v.text)); return () => s.unsubscribe(); }, []);
    return <p>{text}</p>;
}`;
        gate.planUnits({ units: { board: BOARD } });
        assert.equal((await send({ source: board }, "board")).kept, true, "what it uses has no code yet");

        const { response } = await queue.submit(AGENT, { board: {}, watch: { source: sends('"one"') } });
        assert.equal(response.ok, true, JSON.stringify(response));
        assert.equal(gate.getUnit("board")!.source, board);
    });

    it("needs to be there for that, and either all of the code or edits to it", async () => {
        const { send } = setup();
        assert.match((await send({})).problems, /Give its source, or edits/);
        assert.match((await send({ edits: block("a", "b") })).problems, /no code yet/);
        assert.match((await send({ source: sends("1"), edits: "" })).problems, /either source or edits/);
    });

    it("says only the first errors if one mistake causes many", async () => {
        const { send } = setup();
        // All on one line, as from an agent that escaped its line breaks twice
        const { diagnostics } = await send({ source: sends('"a"').replace("\n", "\\n".repeat(200)) });
        assert.equal(diagnostics!.watch.length, 11);
        assert.match(diagnostics!.watch.at(-1)!, /^There are \d+ more/);
    });

    it("is gone once the user turns the last update down", async () => {
        const { gate, send } = setup();
        await send({ source: sends('"one"') });
        gate.approveUnit("watch");
        gate.planUnits({ units: { watch: { ...WATCH, uses: { "t.read": { tier: "full" } } } } });
        await send({ source: sends('"two"') });
        assert.ok(gate.getUnit("watch")!.waiting);
        await send({ source: sends("3") });
        gate.declineUpdate("watch");
        assert.deepEqual([gate.getUnit("watch")!.source, gate.getUnit("watch")!.refused], [sends('"one"'), undefined]);
    });
});
