import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const EVALS_PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TMP_BASE = path.join(EVALS_PKG_ROOT, ".eval-tmp");

export interface TypecheckInput {
    filename: string;
    code: string;
    envDts: string;
    harnessCode: string;
    jsx?: boolean;
}

export interface TypecheckResult {
    ok: boolean;
    diagnostics: string[];
}

export interface ImportCheckResult {
    ok: boolean;
    imports: string[];
    disallowedImports: string[];
    forbiddenCalls: string[];
}

/**
 * Inspects a TypeScript/TSX source file's imports and checks for banned browser/Node escape APIs.
 */
export function checkImportsAndHygiene(
    filename: string,
    code: string,
    allowedImports: readonly string[],
    forbiddenIdentifiers: readonly string[] = ["fetch", "XMLHttpRequest", "WebSocket", "eval"],
): ImportCheckResult {
    const scriptKind = filename.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(filename, code, ts.ScriptTarget.ES2023, true, scriptKind);

    const allowed = new Set(allowedImports);
    const imports: string[] = [];
    const disallowedImports: string[] = [];
    const forbiddenCalls: string[] = [];
    const forbiddenSet = new Set(forbiddenIdentifiers);

    const visit = (node: ts.Node) => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
            const spec = node.moduleSpecifier.text;
            imports.push(spec);
            if (!allowed.has(spec)) {
                disallowedImports.push(spec);
            }
        }
        if (ts.isCallExpression(node)) {
            if (ts.isIdentifier(node.expression) && forbiddenSet.has(node.expression.text)) {
                forbiddenCalls.push(node.expression.text);
            }
            if (
                ts.isPropertyAccessExpression(node.expression) &&
                ts.isIdentifier(node.expression.expression) &&
                (node.expression.expression.text === "window" ||
                    node.expression.expression.text === "globalThis") &&
                forbiddenSet.has(node.expression.name.text)
            ) {
                forbiddenCalls.push(`${node.expression.expression.text}.${node.expression.name.text}`);
            }
        }
        ts.forEachChild(node, visit);
    };

    visit(sf);

    return {
        ok: disallowedImports.length === 0 && forbiddenCalls.length === 0,
        imports,
        disallowedImports,
        forbiddenCalls,
    };
}

/**
 * Runs a real TypeScript compiler typecheck against virtual `@wyco/*` ambient `.d.ts`
 * declarations plus a daemon-generated output-type assertion harness.
 */
export function typecheckComponent(input: TypecheckInput): TypecheckResult {
    const runDir = path.join(TMP_BASE, crypto.randomUUID());
    fs.mkdirSync(runDir, { recursive: true });

    try {
        const entryPath = path.join(runDir, input.filename);
        const envPath = path.join(runDir, "wyco-env.d.ts");
        const harnessPath = path.join(
            runDir,
            input.jsx ? "_harness.tsx" : "_harness.ts",
        );

        const envContent = input.jsx
            ? `${input.envDts}\n\ndeclare namespace JSX {\n    type Element = import("react").JSX.Element;\n}\n`
            : input.envDts;

        fs.writeFileSync(entryPath, input.code, "utf8");
        fs.writeFileSync(envPath, envContent, "utf8");
        fs.writeFileSync(harnessPath, input.harnessCode, "utf8");

        const compilerOptions: ts.CompilerOptions = {
            target: ts.ScriptTarget.ES2023,
            lib: input.jsx ? ["lib.es2023.d.ts", "lib.dom.d.ts"] : ["lib.es2023.d.ts"],
            module: ts.ModuleKind.ESNext,
            moduleResolution: ts.ModuleResolutionKind.Bundler,
            jsx: input.jsx ? ts.JsxEmit.ReactJSX : ts.JsxEmit.None,
            strict: true,
            noEmit: true,
            skipLibCheck: true,
            esModuleInterop: true,
            allowSyntheticDefaultImports: true,
        };

        const program = ts.createProgram([entryPath, envPath, harnessPath], compilerOptions);
        const rawDiagnostics = ts.getPreEmitDiagnostics(program);

        const diagnostics = rawDiagnostics.map((d) => {
            const msg = ts.flattenDiagnosticMessageText(d.messageText, "\n");
            if (d.file && d.start !== undefined) {
                const { line, character } = d.file.getLineAndCharacterOfPosition(d.start);
                const fileLabel = path.basename(d.file.fileName);
                return `${fileLabel}:${line + 1}:${character + 1} TS${d.code}: ${msg}`;
            }
            return `TS${d.code}: ${msg}`;
        });

        return {
            ok: diagnostics.length === 0,
            diagnostics,
        };
    } finally {
        fs.rmSync(runDir, { recursive: true, force: true });
    }
}
