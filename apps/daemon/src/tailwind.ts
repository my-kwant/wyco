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

/** Collects whole class names, leaving out pieces of one such as the `text-` in `text-${x}`. */
class ClassNames {
    readonly found = new Set<string>();

    add(text: string, { cutStart = false, cutEnd = false } = {}): void {
        const words = text.split(/\s+/);
        if (cutStart) {
            words.shift();
        }
        if (cutEnd) {
            words.pop();
        }

        for (const word of words) {
            if (word) {
                this.found.add(word);
            }
        }
    }

    /** Text in a condition or an argument is data, not a class, so it is not collected. */
    collect(node: ts.Node): void {
        if (ts.isStringLiteralLike(node)) {
            this.add(node.text);
        } else if (ts.isTemplateExpression(node)) {
            this.collectTemplate(node);
        } else if (ts.isConditionalExpression(node)) {
            this.collect(node.whenTrue);
            this.collect(node.whenFalse);
        } else if (ts.isBinaryExpression(node)) {
            this.collectBinary(node);
        } else if (ts.isJsxExpression(node) || ts.isParenthesizedExpression(node)) {
            if (node.expression) {
                this.collect(node.expression);
            }
        }
    }

    private collectTemplate(node: ts.TemplateExpression): void {
        this.add(node.head.text, { cutEnd: true });

        node.templateSpans.forEach((span, i) => {
            const isLast = i === node.templateSpans.length - 1;
            this.collect(span.expression);
            this.add(span.literal.text, { cutStart: true, cutEnd: !isLast });
        });
    }

    private collectBinary(node: ts.BinaryExpression): void {
        switch (node.operatorToken.kind) {
            case ts.SyntaxKind.AmpersandAmpersandToken:
                this.collect(node.right);
                break;
            case ts.SyntaxKind.BarBarToken:
            case ts.SyntaxKind.QuestionQuestionToken:
                this.collect(node.left);
                this.collect(node.right);
                break;
        }
    }
}

/** Class names written as text inside `className`. */
function classNamesIn(source: string): Set<string> {
    const file = ts.createSourceFile(
        "view.tsx",
        source,
        ts.ScriptTarget.ES2023,
        true,
        ts.ScriptKind.TSX,
    );
    const names = new ClassNames();

    const visit = (node: ts.Node): void => {
        const isClassName = ts.isJsxAttribute(node) && node.name.getText(file) === "className";
        if (isClassName && node.initializer) {
            names.collect(node.initializer);
        }
        ts.forEachChild(node, visit);
    };
    visit(file);

    return names.found;
}

/** Classes that need no rule of Tailwind's: wyco's own, markers, and any the view styles itself. */
function isDefinedElsewhere(name: string, source: string): boolean {
    const ownClasses: readonly string[] = VIEW_CLASSES;
    const isMarker = /^(group|peer)(\/|$)|^recharts-/.test(name);
    return ownClasses.includes(name) || isMarker || source.includes(`.${name}`);
}

/** CSS for the Tailwind classes a view uses, and the class names that have no effect. */
export async function tailwindFor(source: string): Promise<{ css: string; unknown: string[] }> {
    // A compiler keeps every class it has seen, so each view gets its own
    const { build } = await compile(THEME, { base: import.meta.dirname, loadStylesheet });

    const unknown: string[] = [];
    let css = build([]);
    for (const name of classNamesIn(source)) {
        const next = build([name]);
        const addsNoRule = next === css;
        if (addsNoRule && !isDefinedElsewhere(name, source)) {
            unknown.push(name);
        }
        css = next;
    }

    // Classes can also sit in variables, so offer every other word; unused rules are harmless
    const words = source.split(/[\s"'`{}(),;<>=]+/).filter(Boolean);
    return { css: build(words), unknown };
}
