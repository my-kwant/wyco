import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { capabilityExportName, isAction } from "@wyco/core";
import { VIEW_COLORS, VIEW_LIBRARIES, type ViewLibrary } from "@wyco/core/view";
import * as esbuild from "esbuild";
import ts from "typescript";
import { usesBySource, type CapabilityUse, type DescribedEnvironment } from "../gate/environments.js";
import { generateComponentEnvironment, jsonSchemaToTsType } from "./codegen.js";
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

function allowedImportsFor(
    environment: DescribedEnvironment,
    libraries: readonly ViewLibrary[] = VIEW_LIBRARIES,
): Set<string> {
    const allowed = new Set<string>(["rxjs", "rxjs/operators", "@wyco/core"]);

    if (environment.component === "view") {
        allowed.add("react");
        allowed.add("react/jsx-runtime");

        if (libraries.includes("recharts")) {
            allowed.add("recharts");
        }

        if (environment.streams.length > 0 || environment.props_schema !== undefined) {
            allowed.add("@wyco/app");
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

/**
 * Typechecks a watcher.ts component against its plan-generated `@wyco/*` `.d.ts`
 * (tier-projected types + JSDoc constraints) and hidden `WatcherOutput` assertion harness.
 */
export function typecheckWatcher(
    environment: DescribedEnvironment,
    sourceCode: string,
): CompileDiagnosticResult {
    const allowed = allowedImportsFor(environment);
    const importErrors = checkImports("watcher.ts", sourceCode, allowed);
    if (importErrors.length > 0) {
        return { ok: false, diagnostics: importErrors };
    }

    const env = generateComponentEnvironment(environment);
    const runDir = path.join(TMP_BASE, crypto.randomUUID());
    fs.mkdirSync(runDir, { recursive: true });

    try {
        const watcherPath = path.join(runDir, "watcher.ts");
        const envPath = path.join(runDir, "wyco-env.d.ts");
        const harnessPath = path.join(runDir, "_harness.ts");

        fs.writeFileSync(watcherPath, sourceCode, "utf8");
        fs.writeFileSync(envPath, env.dts, "utf8");
        fs.writeFileSync(harnessPath, env.outputHarness ?? "", "utf8");

        const program = ts.createProgram([watcherPath, envPath, harnessPath], {
            target: ts.ScriptTarget.ES2023,
            lib: ["lib.es2023.d.ts"],
            module: ts.ModuleKind.ESNext,
            moduleResolution: ts.ModuleResolutionKind.Bundler,
            strict: true,
            noEmit: true,
            skipLibCheck: true,
            esModuleInterop: true,
        });

        const diagnostics = ts.getPreEmitDiagnostics(program).map((d) => {
            const msg = ts.flattenDiagnosticMessageText(d.messageText, "\n");
            if (d.file && d.start !== undefined) {
                const { line, character } = d.file.getLineAndCharacterOfPosition(d.start);
                return `${path.basename(d.file.fileName)}:${line + 1}:${character + 1} TS${d.code}: ${msg}`;
            }
            return `TS${d.code}: ${msg}`;
        });

        return { ok: diagnostics.length === 0, diagnostics };
    } finally {
        fs.rmSync(runDir, { recursive: true, force: true });
    }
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

(async () => {
    const reader = Deno.stdin.readable.getReader();
    let buffer = "";
    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let nl;
            while ((nl = buffer.indexOf("\\n")) !== -1) {
                const line = buffer.slice(0, nl).trim();
                buffer = buffer.slice(nl + 1);
                if (!line) continue;
                let frame;
                try {
                    frame = JSON.parse(line);
                } catch {
                    continue;
                }
                const entry = pending.get(frame.req_id);
                if (!entry) continue;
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

export function __wycoNotify(level, message) {
    __wycoSendFrame({ type: "notify", level, message: String(message) });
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
            if (!frame || typeof frame !== "object") return;
            const entry = pending.get(frame.req_id);
            if (!entry) return;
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

export function __wycoSubscribeStream(streamId) {
    return new Observable((subscriber) => {
        const req_id = crypto.randomUUID();
        pending.set(req_id, {
            onData: (v) => subscriber.next(v),
            onComplete: () => subscriber.complete(),
            onError: (err) => subscriber.error(err),
        });
        sendFrame({ type: "subscribe_stream", req_id, stream_id: streamId });
        return () => {
            if (pending.delete(req_id)) {
                sendFrame({ type: "cancel", req_id });
            }
        };
    });
}

export function __wycoNotify(level, message) {
    sendFrame({ type: "notify", level, message: String(message) });
}
`.trim();

function buildServerShimSource(caps: readonly CapabilityUse[], bridgeImport: string): string {
    const lines = [
        `import { __wycoInvokeObservable, __wycoInvokePromise } from "${bridgeImport}";`,
    ];
    for (const cap of caps) {
        const fnName = capabilityExportName(cap.id, cap.source);
        if (isAction(cap)) {
            lines.push(
                `export function ${fnName}(input) { return __wycoInvokePromise(${JSON.stringify(cap.id)}, input); }`,
            );
        } else {
            lines.push(
                `export function ${fnName}(input) { return __wycoInvokeObservable(${JSON.stringify(cap.id)}, input); }`,
            );
        }
    }
    return lines.join("\n");
}

function buildVirtualModules(
    { component, capabilities, streams, props_schema }: DescribedEnvironment,
    bridgeSource: string,
): Map<string, string> {
    const modules = new Map<string, string>();
    const bridgeId = "@wyco/__bridge";
    modules.set(bridgeId, bridgeSource);
    modules.set(
        "@wyco/core",
        `import { __wycoNotify } from "${bridgeId}";\nexport const notify = __wycoNotify;\n`,
    );

    for (const [source, uses] of usesBySource(capabilities)) {
        modules.set(`@wyco/${source}`, buildServerShimSource(uses, bridgeId));
    }

    if (component === "view") {
        if (streams.length > 0) {
            const lines = [
                `import { __wycoSubscribeStream } from "${bridgeId}";`,
                ...streams.map(
                    ({ id }) => `export const ${id}$ = __wycoSubscribeStream(${JSON.stringify(id)});`,
                ),
            ];
            modules.set("@wyco/app", lines.join("\n"));
        } else if (props_schema) {
            modules.set("@wyco/app", `export {};`);
        }
    }

    return modules;
}

/**
 * Typechecks and bundles a `watcher.ts` into a self-contained ESM bundle ready to run
 * inside `deno run --deny-all --no-remote --no-npm` with zero runtime imports.
 */
export async function compileAndBundleWatcher(
    environment: DescribedEnvironment,
    sourceCode: string,
): Promise<BundleResult> {
    const tc = typecheckWatcher(environment, sourceCode);
    if (!tc.ok) {
        return { ok: false, diagnostics: tc.diagnostics };
    }

    const virtualModules = buildVirtualModules(environment, DENO_IPC_BRIDGE_SOURCE);

    const entrySource = `
import { isObservable } from "rxjs";
import { __wycoSendFrame } from "@wyco/__bridge";
import watcher$ from "./watcher.ts";

if (!isObservable(watcher$)) {
    console.error("wyco watcher error: default export is not an RxJS Observable");
    Deno.exit(1);
}

// Not at once: what the program does in finalize() comes after its end
const exitSoon = (code) => queueMicrotask(() => Deno.exit(code));

watcher$.subscribe({
    next: (value) => {
        __wycoSendFrame({ type: "emit", value });
    },
    error: (err) => {
        console.error("wyco watcher stream error:", err instanceof Error ? err.stack ?? err.message : String(err));
        exitSoon(1);
    },
    complete: () => exitSoon(0),
});
`.trim();

    const plugin: esbuild.Plugin = {
        name: "wyco-watcher-virtual",
        setup(build) {
            build.onResolve({ filter: /^@wyco\// }, (args) => {
                if (virtualModules.has(args.path)) {
                    return { path: args.path, namespace: "wyco-virtual" };
                }
                return {
                    errors: [{ text: `Disallowed or undeclared capability module "${args.path}"` }],
                };
            });
            build.onResolve({ filter: /^\.\/watcher\.ts$/ }, () => ({
                path: "watcher.ts",
                namespace: "wyco-watcher-src",
            }));
            build.onLoad({ filter: /.*/, namespace: "wyco-virtual" }, (args) => ({
                contents: virtualModules.get(args.path) ?? "",
                loader: "js",
                resolveDir: DAEMON_PKG_ROOT,
            }));
            build.onLoad({ filter: /.*/, namespace: "wyco-watcher-src" }, () => ({
                contents: sourceCode,
                loader: "ts",
                resolveDir: DAEMON_PKG_ROOT,
            }));
        },
    };

    try {
        const res = await esbuild.build({
            stdin: {
                contents: entrySource,
                loader: "ts",
                resolveDir: DAEMON_PKG_ROOT,
                sourcefile: "_wyco_worker_entry.ts",
            },
            bundle: true,
            format: "esm",
            platform: "neutral",
            mainFields: ["module", "main"],
            target: "es2022",
            write: false,
            plugins: [plugin],
        });

        const output = res.outputFiles?.[0]?.text;
        if (!output) {
            return { ok: false, diagnostics: ["esbuild produced no output"] };
        }
        return { ok: true, code: output, diagnostics: [] };
    } catch (err) {
        return {
            ok: false,
            diagnostics: [err instanceof Error ? err.message : String(err)],
        };
    }
}

/**
 * Typechecks a React `view.tsx` against its plan-generated `@wyco/*` `.d.ts`
 * and verifies that `export default` is a valid React component.
 */
function typecheckView(
    environment: DescribedEnvironment,
    sourceCode: string,
    libraries: readonly ViewLibrary[] = VIEW_LIBRARIES,
): CompileDiagnosticResult {
    const allowed = allowedImportsFor(environment, libraries);
    const importErrors = checkImports("view.tsx", sourceCode, allowed);
    if (importErrors.length > 0) {
        return { ok: false, diagnostics: importErrors };
    }

    const env = generateComponentEnvironment(environment);
    const runDir = path.join(TMP_BASE, crypto.randomUUID());
    fs.mkdirSync(runDir, { recursive: true });

    try {
        const viewPath = path.join(runDir, "view.tsx");
        const envPath = path.join(runDir, "wyco-env.d.ts");
        const harnessPath = path.join(runDir, "_harness.tsx");

        const propsSchema = environment.props_schema;
        const harnessLines = [`import React from "react";`, `import View from "./view";`];
        if (propsSchema) {
            // Not createElement: it rejects `props?: ViewProps` and `Partial<ViewProps>`,
            // which is how a view says that its props may arrive late
            harnessLines.push(
                `type ExpectedProps = ${jsonSchemaToTsType(propsSchema, "")};`,
                `type Accepted = ((props: ExpectedProps) => React.ReactNode) | React.ComponentClass<ExpectedProps>;`,
                `const _view: Accepted = View;`,
                `void _view;`,
            );
        } else {
            harnessLines.push(
                `const _el: React.ReactElement = React.createElement(View);`,
                `void _el;`,
            );
        }

        fs.writeFileSync(viewPath, sourceCode, "utf8");
        fs.writeFileSync(envPath, env.dts, "utf8");
        fs.writeFileSync(harnessPath, harnessLines.join("\n"), "utf8");

        const program = ts.createProgram([viewPath, envPath, harnessPath], {
            target: ts.ScriptTarget.ES2023,
            lib: ["lib.es2023.d.ts", "lib.dom.d.ts"],
            module: ts.ModuleKind.ESNext,
            moduleResolution: ts.ModuleResolutionKind.Bundler,
            jsx: ts.JsxEmit.ReactJSX,
            strict: true,
            noEmit: true,
            skipLibCheck: true,
            esModuleInterop: true,
            allowSyntheticDefaultImports: true,
        });

        const diagnostics = ts.getPreEmitDiagnostics(program).map((d) => {
            const msg = ts.flattenDiagnosticMessageText(d.messageText, "\n");
            if (d.file && d.start !== undefined) {
                const { line, character } = d.file.getLineAndCharacterOfPosition(d.start);
                return `${path.basename(d.file.fileName)}:${line + 1}:${character + 1} TS${d.code}: ${msg}`;
            }
            return `TS${d.code}: ${msg}`;
        });

        return { ok: diagnostics.length === 0, diagnostics };
    } finally {
        fs.rmSync(runDir, { recursive: true, force: true });
    }
}

/**
 * Typechecks and bundles a React `view.tsx` into a completely self-contained browser ESM
 * script (including React + ReactDOM mount + MessageChannel shims) ready for a
 * `default-src 'none'` sandboxed iframe with zero runtime network fetches.
 */
export async function bundleViewComponent(
    environment: DescribedEnvironment,
    sourceCode: string,
    libraries: readonly ViewLibrary[] = VIEW_LIBRARIES,
): Promise<BundleResult> {
    const tc = typecheckView(environment, sourceCode, libraries);
    if (!tc.ok) {
        return { ok: false, diagnostics: tc.diagnostics };
    }

    const virtualModules = buildVirtualModules(environment, BROWSER_BRIDGE_SOURCE);

    let css = "";
    let warnings: string[] = [];
    if (libraries.includes("tailwind")) {
        const tailwind = await tailwindFor(sourceCode);
        const colours = VIEW_COLORS.join(", ");

        css = tailwind.css;
        warnings = tailwind.unknown.map(
            (name) => `view.tsx: class "${name}" has no effect. Colours are ${colours}.`,
        );
    }

    const mountEntry = `
const style = document.createElement("style");
style.textContent = ${JSON.stringify(css)};
document.head.append(style);
import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import View from "./view.tsx";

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

    const plugin: esbuild.Plugin = {
        name: "wyco-view-virtual",
        setup(build) {
            build.onResolve({ filter: /^@wyco\// }, (args) => {
                if (virtualModules.has(args.path)) {
                    return { path: args.path, namespace: "wyco-virtual" };
                }
                return {
                    errors: [{ text: `Disallowed or undeclared capability module "${args.path}"` }],
                };
            });
            build.onResolve({ filter: /^\.\/view\.tsx$/ }, () => ({
                path: "view.tsx",
                namespace: "wyco-view-src",
            }));
            build.onLoad({ filter: /.*/, namespace: "wyco-virtual" }, (args) => ({
                contents: virtualModules.get(args.path) ?? "",
                loader: "js",
                resolveDir: DAEMON_PKG_ROOT,
            }));
            build.onLoad({ filter: /.*/, namespace: "wyco-view-src" }, () => ({
                contents: sourceCode,
                loader: "tsx",
                resolveDir: DAEMON_PKG_ROOT,
            }));
        },
    };

    try {
        const res = await esbuild.build({
            stdin: {
                contents: mountEntry,
                loader: "tsx",
                resolveDir: DAEMON_PKG_ROOT,
                sourcefile: "_wyco_view_mount.tsx",
            },
            bundle: true,
            format: "esm",
            platform: "browser",
            jsx: "automatic",
            define: {
                "process.env.NODE_ENV": '"production"',
            },
            // Names are kept, so an error the render check reports still makes sense
            minifyWhitespace: true,
            minifySyntax: true,
            write: false,
            plugins: [plugin],
        });

        const output = res.outputFiles?.[0]?.text;
        if (!output) {
            return { ok: false, diagnostics: ["esbuild produced no view bundle"] };
        }
        return { ok: true, code: output, diagnostics: [], warnings };
    } catch (err) {
        return {
            ok: false,
            diagnostics: [err instanceof Error ? err.message : String(err)],
        };
    }
}
