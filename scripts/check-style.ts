/**
 * Checks two rules of style that the compiler doesn't know:
 * - Every `if` and `else` has braces.
 * - The private methods of a class come last, after everything else in it.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const ROOT = path.join(import.meta.dirname, "..");
const files = fs.globSync("{apps,examples,packages,scripts}/**/*.{ts,tsx}", {
    cwd: ROOT,
    exclude: (file) => /^(node_modules|dist|\..+)$/.test(path.basename(file)),
});

function isPrivateMethod(member: ts.ClassElement): boolean {
    return (
        (ts.isMethodDeclaration(member) || ts.isAccessor(member)) &&
        (ts.isPrivateIdentifier(member.name) ||
            (ts.getCombinedModifierFlags(member) & ts.ModifierFlags.Private) !== 0)
    );
}

function problemsIn(node: ts.Node): Array<[ts.Node, string]> {
    if (ts.isIfStatement(node)) {
        const { thenStatement, elseStatement } = node;
        return [thenStatement, elseStatement]
            // An `else if` is checked as an `if` of its own
            .filter((branch) => branch && !ts.isBlock(branch) && !(branch === elseStatement && ts.isIfStatement(branch)))
            .map((branch) => [branch!, `Put braces around this branch of the "if"`]);
    }
    if (ts.isClassLike(node)) {
        const last = node.members.findLastIndex((member) => !isPrivateMethod(member));
        return node.members
            .slice(0, Math.max(last, 0))
            .filter(isPrivateMethod)
            .map((member) => [member, `Move the private "${member.name!.getText()}" to the bottom of its class`]);
    }
    return [];
}

let count = 0;
for (const file of files.sort()) {
    const text = fs.readFileSync(path.join(ROOT, file), "utf8");
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const check = (node: ts.Node): void => {
        for (const [where, problem] of problemsIn(node)) {
            const { line, character } = source.getLineAndCharacterOfPosition(where.getStart());
            console.error(`${file}:${line + 1}:${character + 1} ${problem}`);
            count++;
        }
        ts.forEachChild(node, check);
    };
    check(source);
}

if (count > 0) {
    console.error(`\n${count} problems with the coding style`);
    process.exitCode = 1;
}
