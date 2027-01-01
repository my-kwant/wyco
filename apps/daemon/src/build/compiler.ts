import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { capabilityExportName } from "@wyco/core";
import { inControlId, startId, takeControlId } from "@wyco/core/shell";
import { VIEW_COLORS, VIEW_LIBRARIES, type ViewLibrary } from "@wyco/core/view";
import * as esbuild from "esbuild";
import ts from "typescript";
import {
    usesBySource,
    type CapabilityUse,
    type ChangedDevice,
    type DescribedEnvironment,
} from "../gate/environments.js";
import { firstOf } from "../problems.js";
import { generateDeclarations } from "./codegen.js";
import { tailwindFor } from "./tailwind.js";

const DAEMON_PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TMP_BASE = path.join(DAEMON_PKG_ROOT, ".wyco-tmp");

export interface CompileDiagnosticResult {
    ok: boolean;
    diagnostics: string[];
}

export interface BundleResult {
    ok: boolean;
    code?: string;
    diagnostics: string[];
    /** Things that compile but have no effect. */
    warnings?: string[];
}

function allowedImportsFor(environment: DescribedEnvironment, libraries: readonly ViewLibrary[]): Set<string> {
    const allowed = new Set<string>(["rxjs", "rxjs/operators"]);

    if (environment.runs === "screen") {
        allowed.add("react");
        allowed.add("react/jsx-runtime");
        if (libraries.includes("recharts")) {
            allowed.add("recharts");
        }
    }

    for (const { source } of environment.capabilities) {
        allowed.add(`@wyco/${source}`);
    }
    return allowed;
}

function checkImports(
    filename: string,
    code: string,
    allowed: ReadonlySet<string>,
): string[] {
    const scriptKind = filename.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(filename, code, ts.ScriptTarget.ES2023, true, scriptKind);
    const errors: string[] = [];

    const visit = (node: ts.Node) => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
            const spec = node.moduleSpecifier.text;
            if (!allowed.has(spec)) {
                errors.push(
                    `${filename}: Disallowed import "${spec}" (permitted: ${[...allowed].sort().join(", ")})`,
                );
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(sf);
    return errors;
}

/** Fails to compile unless the unit exports what wyco calls. */
function harnessFor({ runs, input, output }: DescribedEnvironment): string {
    if (runs === "background") {
        return [
            `import type { Observable } from "rxjs";`,
            `import unit from "./unit";`,
            `const _unit: (${input ? "input: Input" : ""}) => Observable<${output ? "Output" : "unknown"}> = unit;`,
            `void _unit;`,
        ].join("\n");
    }

    const lines = [`import React from "react";`, `import View from "./unit";`];
    if (input) {
        // Not createElement: it rejects `props?: Input` and `Partial<Input>`, which is how a view says
        // that its input may arrive late
        lines.push(
            `type Accepted = ((props: Input) => React.ReactNode) | React.ComponentClass<Input>;`,
            `const _view: Accepted = View;`,
        );
    } else {
        lines.push(`const _view: React.ReactElement = React.createElement(View);`);
    }
    return [...lines, `void _view;`].join("\n");
}

/** Checks a unit's code against the declarations of what it may use, and what it has to export. */
export function typecheck(
    environment: DescribedEnvironment,
    sourceCode: string,
    libraries: readonly ViewLibrary[] = VIEW_LIBRARIES,
): CompileDiagnosticResult {
    const isView = environment.runs === "screen";
    const extension = isView ? "tsx" : "ts";
    const allowed = allowedImportsFor(environment, libraries);
    const importErrors = checkImports(`unit.${extension}`, sourceCode, allowed);
    if (importErrors.length > 0) {
        return { ok: false, diagnostics: importErrors };
    }

    const runDir = path.join(TMP_BASE, crypto.randomUUID());
    fs.mkdirSync(runDir, { recursive: true });

    try {
        const contents = {
            [`unit.${extension}`]: sourceCode,
            "wyco-env.d.ts": generateDeclarations(environment),
            [`_harness.${extension}`]: harnessFor(environment),
        };
        for (const [name, content] of Object.entries(contents)) {
            fs.writeFileSync(path.join(runDir, name), content, "utf8");
        }

        const program = ts.createProgram(
            Object.keys(contents).map((name) => path.join(runDir, name)),
            {
                target: ts.ScriptTarget.ES2023,
                lib: ["lib.es2023.d.ts", ...(isView ? ["lib.dom.d.ts"] : [])],
                module: ts.ModuleKind.ESNext,
                moduleResolution: ts.ModuleResolutionKind.Bundler,
                ...(isView ? { jsx: ts.JsxEmit.ReactJSX } : {}),
                strict: true,
                noEmit: true,
                skipLibCheck: true,
                esModuleInterop: true,
            },
        );

        const diagnostics = ts.getPreEmitDiagnostics(program).map((d) => {
            const msg = ts.flattenDiagnosticMessageText(d.messageText, "\n");
            if (d.file && d.start !== undefined) {
                const { line, character } = d.file.getLineAndCharacterOfPosition(d.start);
                const name = path.basename(d.file.fileName);
                const found = `${name}:${line + 1}:${character + 1} TS${d.code}: ${msg}`;
                if (name !== `unit.${extension}`) {
                    return found;
                }
                // An agent that edits a part of the code can't count its lines
                return `${found}\n    in: ${sourceCode.split(/\r?\n/)[line].trim().slice(0, 160)}`;
            }
            return `TS${d.code}: ${msg}`;
        });

        return { ok: diagnostics.length === 0, diagnostics: firstOf(diagnostics) };
    } finally {
        fs.rmSync(runDir, { recursive: true, force: true });
    }
}

/** Where the code that runs finds the IDs of what the user turned off. */
const TURNED_OFF = "__wycoTurnedOff";

/** The code of a unit for a user who turned these off. In their place, it finds `undefined`. */
export function withTurnedOff(bundle: string, ids: readonly string[]): string {
    return ids.length > 0 ? `globalThis.${TURNED_OFF} = ${JSON.stringify(ids)};\n${bundle}` : bundle;
}

const DENO_IPC_BRIDGE_SOURCE = `
import { Observable } from "rxjs";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// Written at once, not queued: what is still in a queue when the program ends is lost
export function __wycoSendFrame(frame) {
    const bytes = encoder.encode(JSON.stringify(frame) + "\\n");
    try {
        for (let at = 0; at < bytes.length; ) {
            at += Deno.stdout.writeSync(bytes.subarray(at));
        }
    } catch (err) {
        // The daemon is most likely gone. A program that never pauses would not notice by its input
        console.error(err);
        Deno.exit(1);
    }
}

const pending = new Map();

let start;
/** What the program was started with. */
export const __wycoInput = new Promise((resolve) => {
    start = resolve;
});

(async () => {
    const reader = Deno.stdin.readable.getReader();
    let buffer = "";
    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done) {
                break;
            }
            buffer += decoder.decode(value, { stream: true });
            let nl;
            while ((nl = buffer.indexOf("\\n")) !== -1) {
                const line = buffer.slice(0, nl).trim();
                buffer = buffer.slice(nl + 1);
                if (!line) {
                    continue;
                }
                let frame;
                try {
                    frame = JSON.parse(line);
                } catch {
                    continue;
                }
                if (frame.type === "start") {
                    start(frame.input);
                    continue;
                }
                const entry = pending.get(frame.req_id);
                if (!entry) {
                    continue;
                }
                if (frame.type === "data") {
                    entry.onData(frame.signal?.value);
                } else if (frame.type === "complete") {
                    pending.delete(frame.req_id);
                    entry.onComplete();
                } else if (frame.type === "error") {
                    pending.delete(frame.req_id);
                    entry.onError(new Error(\`\${frame.code}: \${frame.message}\`));
                }
            }
        }
    } finally {
        // The daemon stopped this program, or is gone. At once: finalize() could write, and fail
        Deno.exit(0);
    }
})();

export function __wycoInvokeObservable(capabilityId, input) {
    return new Observable((subscriber) => {
        const req_id = crypto.randomUUID();
        pending.set(req_id, {
            onData: (v) => subscriber.next(v),
            onComplete: () => subscriber.complete(),
            onError: (err) => subscriber.error(err),
        });
        __wycoSendFrame({
            type: "invoke",
            req_id,
            capability_id: capabilityId,
            input: input === undefined ? {} : input,
        });
        return () => {
            if (pending.delete(req_id)) {
                __wycoSendFrame({ type: "cancel", req_id });
            }
        };
    });
}

export function __wycoInvokePromise(capabilityId, input) {
    return new Promise((resolve, reject) => {
        const req_id = crypto.randomUUID();
        let lastValue = undefined;
        pending.set(req_id, {
            onData: (v) => { lastValue = v; },
            onComplete: () => resolve(lastValue),
            onError: (err) => reject(err),
        });
        __wycoSendFrame({
            type: "invoke",
            req_id,
            capability_id: capabilityId,
            input: input === undefined ? {} : input,
        });
    });
}
`.trim();

const BROWSER_BRIDGE_SOURCE = `
import { Observable } from "rxjs";

const pending = new Map();
let port = null;
const queued = [];

function getPort() {
    if (!port && globalThis.__wycoPort) {
        port = globalThis.__wycoPort;
        port.onmessage = (ev) => {
            const frame = ev.data;
            if (!frame || typeof frame !== "object") {
                return;
            }
            const entry = pending.get(frame.req_id);
            if (!entry) {
                return;
            }
            if (frame.type === "data") {
                entry.onData(frame.signal?.value);
            } else if (frame.type === "complete") {
                pending.delete(frame.req_id);
                entry.onComplete();
            } else if (frame.type === "error") {
                pending.delete(frame.req_id);
                entry.onError(new Error(\`\${frame.code}: \${frame.message}\`));
            }
        };
        while (queued.length > 0) {
            port.postMessage(queued.shift());
        }
    }
    return port;
}

function sendFrame(frame) {
    const p = getPort();
    if (p) {
        p.postMessage(frame);
    } else {
        queued.push(frame);
    }
}

export function __wycoInvokeObservable(capabilityId, input) {
    return new Observable((subscriber) => {
        const req_id = crypto.randomUUID();
        pending.set(req_id, {
            onData: (v) => subscriber.next(v),
            onComplete: () => subscriber.complete(),
            onError: (err) => subscriber.error(err),
        });
        sendFrame({
            type: "invoke",
            req_id,
            capability_id: capabilityId,
            input: input === undefined ? {} : input,
        });
        return () => {
            if (pending.delete(req_id)) {
                sendFrame({ type: "cancel", req_id });
            }
        };
    });
}

export function __wycoInvokePromise(capabilityId, input) {
    return new Promise((resolve, reject) => {
        const req_id = crypto.randomUUID();
        let lastValue = undefined;
        pending.set(req_id, {
            onData: (v) => { lastValue = v; },
            onComplete: () => resolve(lastValue),
            onError: (err) => reject(err),
        });
        sendFrame({
            type: "invoke",
            req_id,
            capability_id: capabilityId,
            input: input === undefined ? {} : input,
        });
    });
}
`.trim();

function buildServerShimSource(
    caps: readonly CapabilityUse[],
    bridgeImport: string,
    device: ChangedDevice | undefined,
): string {
    const lines = [
        `import { __wycoInvokeObservable, __wycoInvokePromise } from "${bridgeImport}";`,
    ];
    const follow = (id: string) => `() => __wycoInvokeObservable(${JSON.stringify(id)}, {})`;
    for (const cap of caps) {
        const name = capabilityExportName(cap.id, cap.source);
        const id = JSON.stringify(cap.id);
        const invoke = cap.shape === "action" ? "__wycoInvokePromise" : "__wycoInvokeObservable";
        const start = cap.start ? `, { start: ${follow(startId(cap.id))} }` : "";
        const call = `Object.assign((input) => ${invoke}(${id}, input)${start})`;
        const isOff = `globalThis.${TURNED_OFF}?.includes(${id})`;
        lines.push(`export const ${name} = ${cap.optional ? `${isOff} ? undefined : ` : ""}${call};`);
    }
    if (device) {
        lines.push(`export const inControl = ${follow(inControlId(device.source))};`);
        lines.push(`export const takeControl = ${follow(takeControlId(device.source))};`);
    }
    return lines.join("\n");
}

function buildVirtualModules(
    { capabilities, devices }: DescribedEnvironment,
    bridgeSource: string,
): Map<string, string> {
    const bridgeId = "@wyco/__bridge";
    const modules = new Map([[bridgeId, bridgeSource]]);
    for (const [source, uses] of usesBySource(capabilities)) {
        const device = devices.find((other) => other.source === source);
        modules.set(`@wyco/${source}`, buildServerShimSource(uses, bridgeId, device));
    }
    return modules;
}

/** Joins a unit's code with `entry`, which runs it, and with all that both import, into one script. */
async function bundle(
    unit: { fileName: string; source: string; modules: ReadonlyMap<string, string> },
    entry: string,
    options: esbuild.BuildOptions,
): Promise<BundleResult> {
    const loader = unit.fileName.endsWith(".tsx") ? "tsx" : "ts";
    const plugin: esbuild.Plugin = {
        name: "wyco-virtual",
        setup(build) {
            build.onResolve({ filter: /^@wyco\// }, ({ path: name }) =>
                unit.modules.has(name)
                    ? { path: name, namespace: "wyco-virtual" }
                    : { errors: [{ text: `Disallowed or undeclared capability module "${name}"` }] },
            );
            build.onResolve({ filter: /^\.\/unit$/ }, () => ({ path: unit.fileName, namespace: "wyco-unit" }));
            build.onLoad({ filter: /.*/, namespace: "wyco-virtual" }, ({ path: name }) => ({
                contents: unit.modules.get(name) ?? "",
                loader: "js",
                resolveDir: DAEMON_PKG_ROOT,
            }));
            build.onLoad({ filter: /.*/, namespace: "wyco-unit" }, () => ({
                contents: unit.source,
                loader,
                resolveDir: DAEMON_PKG_ROOT,
            }));
        },
    };

    try {
        const res = await esbuild.build({
            ...options,
            stdin: { contents: entry, loader, resolveDir: DAEMON_PKG_ROOT, sourcefile: `_wyco_entry.${loader}` },
            bundle: true,
            format: "esm",
            write: false,
            plugins: [plugin],
        });
        const output = res.outputFiles?.[0]?.text;
        return output
            ? { ok: true, code: output, diagnostics: [] }
            : { ok: false, diagnostics: ["esbuild produced no output"] };
    } catch (err) {
        return { ok: false, diagnostics: [err instanceof Error ? err.message : String(err)] };
    }
}

const PROGRAM_ENTRY = `
import { isObservable } from "rxjs";
import { __wycoInput, __wycoSendFrame } from "@wyco/__bridge";
import unit from "./unit";

const output$ = unit(await __wycoInput);
if (!isObservable(output$)) {
    console.error("The default export has to return an RxJS Observable");
    Deno.exit(1);
}

// Not at once: what the program does in finalize() comes after its end
const exitSoon = (code) => queueMicrotask(() => Deno.exit(code));

output$.subscribe({
    next: (value) => {
        __wycoSendFrame({ type: "emit", value });
    },
    error: (err) => {
        console.error(err instanceof Error ? err.stack ?? err.message : String(err));
        exitSoon(1);
    },
    complete: () => exitSoon(0),
});
`.trim();

/**
 * Checks and bundles a unit that runs in the background into one script without imports, ready for
 * `deno run --deny-all --no-remote --no-npm`.
 */
export async function compileProgram(
    environment: DescribedEnvironment,
    sourceCode: string,
): Promise<BundleResult> {
    const checked = typecheck(environment, sourceCode);
    if (!checked.ok) {
        return checked;
    }

    const modules = buildVirtualModules(environment, DENO_IPC_BRIDGE_SOURCE);
    return bundle({ fileName: "unit.ts", source: sourceCode, modules }, PROGRAM_ENTRY, {
        platform: "neutral",
        mainFields: ["module", "main"],
        target: "es2022",
    });
}

const viewEntry = (css: string) => `
const style = document.createElement("style");
style.textContent = ${JSON.stringify(css)};
document.head.append(style);
import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import View from "./unit";

function WycoMountRoot() {
    const [props, setProps] = useState(() => (globalThis.__wycoProps ?? {}));

    useEffect(() => {
        const onMessage = (ev) => {
            if (ev.data && ev.data.type === "wyco:props") {
                setProps(ev.data.props ?? {});
            }
        };
        window.addEventListener("message", onMessage);
        return () => window.removeEventListener("message", onMessage);
    }, []);

    return React.createElement(View, props);
}

const rootEl = document.getElementById("root");
if (rootEl) {
    createRoot(rootEl).render(React.createElement(WycoMountRoot));
}
`.trim();

/**
 * Checks and bundles a React view into one script with React in it, ready for a sandboxed frame that
 * can't load anything (`default-src 'none'`).
 */
export async function compileView(
    environment: DescribedEnvironment,
    sourceCode: string,
    libraries: readonly ViewLibrary[] = VIEW_LIBRARIES,
): Promise<BundleResult> {
    const checked = typecheck(environment, sourceCode, libraries);
    if (!checked.ok) {
        return checked;
    }

    let css = "";
    let warnings: string[] = [];
    if (libraries.includes("tailwind")) {
        const tailwind = await tailwindFor(sourceCode);
        const colours = VIEW_COLORS.join(", ");

        css = tailwind.css;
        warnings = tailwind.unknown.map(
            (name) => `Class "${name}" has no effect. Colours are ${colours}.`,
        );
    }

    const modules = buildVirtualModules(environment, BROWSER_BRIDGE_SOURCE);
    const built = await bundle({ fileName: "unit.tsx", source: sourceCode, modules }, viewEntry(css), {
        platform: "browser",
        jsx: "automatic",
        define: { "process.env.NODE_ENV": '"production"' },
        // Names are kept, so an error the render check reports still makes sense
        minifyWhitespace: true,
        minifySyntax: true,
    });
    return { ...built, warnings };
}
