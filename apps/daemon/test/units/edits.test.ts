import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { applyEdits } from "../../dist/exports.js";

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
