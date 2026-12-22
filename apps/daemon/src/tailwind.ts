import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { VIEW_CLASSES, VIEW_COLORS } from "@wyco/core/view";
import { compile } from "tailwindcss";
import ts from "typescript";

const require = createRequire(import.meta.url);

/**
 * Tailwind's own spacing, type and radius scales, but only wyco's colours. Each is backed by a
 * CSS variable of the view's base styles, so every view follows light, dark and user styling.
 */
const THEME = `
@import "tailwindcss/theme.css" layer(theme);
@import "tailwindcss/utilities.css" layer(utilities);
@theme { --color-*: initial; }
@theme inline {
${VIEW_COLORS.map((name) => `  --color-${name}: var(--${name});`).join("\n")}
}`;

const stylesheets = new Map<string, Promise<string>>();

async function loadStylesheet(id: string, base: string) {
    const file = require.resolve(id, { paths: [base] });
    let content = stylesheets.get(file);
    if (!content) {
        content = fs.readFile(file, "utf8");
        stylesheets.set(file, content);
    }
    return { path: file, base: path.dirname(file), content: await content };
}

/** Whole class names written as text inside `className`, leaving out pieces such as `text-${x}`. */
function classNamesIn(source: string): Set<string> {
    const file = ts.createSourceFile("view.tsx", source, ts.ScriptTarget.ES2023, true, ts.ScriptKind.TSX);
    const found = new Set<string>();
    const add = (text: string, cutStart = false, cutEnd = false) => {
        const words = text.split(/\s+/);
        if (cutStart) words.shift();
        if (cutEnd) words.pop();
        for (const word of words) if (word) found.add(word);
    };
    const collect = (node: ts.Node): void => {
        if (ts.isStringLiteralLike(node)) return add(node.text);
        if (ts.isTemplateExpression(node)) {
            add(node.head.text, false, true);
            node.templateSpans.forEach((span, i) => {
                collect(span.expression);
                add(span.literal.text, true, i < node.templateSpans.length - 1);
            });
            return;
        }
        // Text in a condition or an argument is data, not a class
        if (ts.isConditionalExpression(node)) {
            collect(node.whenTrue);
            collect(node.whenFalse);
            return;
        }
        if (ts.isBinaryExpression(node)) {
            const op = node.operatorToken.kind;
            if (op === ts.SyntaxKind.AmpersandAmpersandToken) return collect(node.right);
            if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
                collect(node.left);
                collect(node.right);
            }
            return;
        }
        if (ts.isJsxExpression(node) || ts.isParenthesizedExpression(node)) {
            if (node.expression) collect(node.expression);
        }
    };
    const visit = (node: ts.Node): void => {
        if (ts.isJsxAttribute(node) && node.name.getText(file) === "className" && node.initializer) {
            collect(node.initializer);
        }
        ts.forEachChild(node, visit);
    };
    visit(file);
    return found;
}

/** CSS for the Tailwind classes a view uses, and the class names that have no effect. */
export async function tailwindFor(source: string): Promise<{ css: string; unknown: string[] }> {
    // A compiler keeps every class it has seen, so each view gets its own
    const { build } = await compile(THEME, { base: import.meta.dirname, loadStylesheet });
    const own = new Set<string>(VIEW_CLASSES);
    const unknown: string[] = [];
    let css = build([]);
    for (const name of classNamesIn(source)) {
        const next = build([name]);
        const defined =
            next !== css || own.has(name) || /^(group|peer)(\/|$)|^recharts-/.test(name) ||
            source.includes(`.${name}`);
        if (!defined) unknown.push(name);
        css = next;
    }
    // Classes can also sit in variables, so offer every other word; unused rules are harmless
    css = build(source.split(/[\s"'`{}(),;<>=]+/).filter(Boolean));
    return { css, unknown };
}
