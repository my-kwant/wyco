import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EDIT_FORMS } from "../dist/edits/run.js";
import { CODE, EDIT_TASKS, mistakesIn } from "../dist/edits/tasks.js";

const task = (id: string) => EDIT_TASKS.find((one) => one.id === id)!;
const ENTRY = `    { title: "Read", hint: "Warm, from one side", scene: "reading", percent: 60 },`;
const PARTY = `    { title: "Party", hint: "Colors that move", scene: "rainbow", percent: 100 },`;

describe("Grading changes to code", () => {
    it("accepts the same change in every form", () => {
        const forms = {
            whole: { source: CODE.replace(ENTRY, `${ENTRY}\n${PARTY}`) },
            blocks: { edits: `<<<<<<< SEARCH\n${ENTRY}\n=======\n${ENTRY}\n${PARTY}\n>>>>>>> REPLACE` },
            list: { edits: [{ old_text: ENTRY, new_text: `${ENTRY}\n${PARTY}` }] },
        };
        for (const [form, args] of Object.entries(forms)) {
            const changed = EDIT_FORMS[form]!.read(args, CODE);
            assert.ok("source" in changed, form);
            assert.deepEqual(mistakesIn(task("one-entry"), changed.source), [], form);
        }
    });

    it("finds what is missing, left over or doesn't compile", () => {
        for (const one of EDIT_TASKS) {
            assert.notDeepEqual(mistakesIn(one, CODE), [], one.id);
        }
        assert.match(mistakesIn(task("remove"), CODE.replace("useState(0)", "useState(zero)")).join(), /TS2304.*still has/);
    });

    it("refuses a list that doesn't fit the code", () => {
        for (const edits of [[], "x", [{ old_text: "nowhere", new_text: "" }], [{ old_text: "mode", new_text: "" }]]) {
            assert.ok("problems" in EDIT_FORMS.list!.read({ edits }, CODE));
        }
    });
});
