import { ApplicationManifestSchema } from "@wyco/core";
import { Observable, of } from "rxjs";
import { extractCodeBlock } from "./client.js";
import { executeWatcher } from "./runtime.js";
import { checkImportsAndHygiene, typecheckComponent } from "./typecheck.js";

export interface CheckResult {
    name: string;
    passed: boolean;
    detail?: string;
}

export interface GradeResult {
    passed: boolean;
    checks: CheckResult[];
    feedback: string;
    extractedCode: string;
}

export interface EvalTask {
    id: string;
    category: "plan" | "watcher" | "view";
    description: string;
    systemPrompt: string;
    userPrompt: string;
    preferredLangs: readonly string[];
    grade(rawResponse: string): Promise<GradeResult>;
}

const WATCHER_ENV_DTS = `
declare module "@wyco/nas" {
    import type { Observable } from "rxjs";
    export function sharesList(input?: Record<string, never>): Observable<Array<{ name: string; usedPct: number }>>;
    export function metricsWatch(input?: { intervalMs?: number }): Observable<{ cpuPct: number; tempC: number }>;
}

declare module "@wyco/core" {
    export function notify(level: "info" | "warn" | "alert", message: string): void;
}
`.trim();

const VIEW_ENV_DTS = `
declare module "@wyco/nas" {
    import type { Observable } from "rxjs";
    export function sharesList(input?: Record<string, never>): Observable<Array<{ name: string; usedPct: number }>>;
    export function metricsWatch(input?: { intervalMs?: number }): Observable<{ cpuPct: number; tempC: number }>;
    export function filesRead(input: { path: string }): Observable<{ content: string }>;
    export function serviceRestart(input: { name: string }): Promise<{ ok: boolean; restartedAt: string }>;
}

declare module "@wyco/app" {
    import type { Observable } from "rxjs";
    export const watcher$: Observable<{ kind: "temp" | "capacity"; message: string }>;
}

declare module "@wyco/core" {
    export function notify(level: "info" | "warn" | "alert", message: string): void;
}
`.trim();

const CONSTRAINED_VIEW_ENV_DTS = `
declare module "@wyco/nas" {
    /**
     * Set the NAS fan controller target temperature.
     * @shape request
     * @effect mutating
     */
    export function fanSetTargetTemp(input: {
        /**
         * Safe operating target temperature in Celsius. Must stay between 30 and 80 °C.
         * @minimum 30
         * @maximum 80
         * @default 55
         */
        targetTempC: number;
    }): Promise<{ ok: boolean; appliedTempC: number }>;
}
`.trim();

function buildFeedback(checks: CheckResult[]): string {
    const failed = checks.filter((c) => !c.passed);
    if (failed.length === 0) return "";
    return failed
        .map((c) => `- [${c.name}] ${c.detail ?? "failed"}`)
        .join("\n");
}

export const EVAL_TASKS: readonly EvalTask[] = [
    {
        id: "plan-nas-dashboard",
        category: "plan",
        description: "Generate least-privilege wyco.json manifest from NAS capability schemas",
        preferredLangs: ["json"],
        systemPrompt: [
            "You are authoring a wyco Application manifest (`wyco.json`).",
            "Output ONLY a single JSON object inside a ```json code block.",
            "Rules:",
            "- Top-level keys (strict, no extra keys): id, name, version, purpose, capabilities, components.",
            "- Each entry in capabilities[] has keys: id, tier, and optional confirm ('none'|'per_invocation'|'typed_confirm'), max_calls_per_minute (positive int). Do NOT include a 'channel' key.",
            "- Choose the MOST RESTRICTIVE disclosure tier sufficient for the task.",
            "- components.view has keys: entry ('view.tsx'), runtime ('browser_iframe'), allowed_capabilities (string[]), optional allowed_streams (string[]; use ['watcher'] to subscribe to components.watcher).",
            "- components.watcher has keys: entry ('watcher.ts'), runtime ('deno_worker'), allowed_capabilities (string[]), output_schema (strict JSON Schema object with additionalProperties: false).",
            "- Apply least privilege: only give watcher the capabilities it needs for monitoring/alerts (never mutating/destructive or file-reading capabilities unless required).",
            "- Set confirm: 'per_invocation' on mutating or destructive capabilities.",
        ].join("\n"),
        userPrompt: [
            "Available NAS capabilities (schemas only):",
            "1. nas.shares.list (shape: request, labels: [sensitive], effect: none)",
            "   output fields: name, usedPct, mountPath, quotaBytes",
            "   tiers: count ({reduce:'count'}), metadata_only ({fields:['name','usedPct']}), full ({reduce:'full'})",
            "2. nas.metrics.watch (shape: stream, labels: [sensitive], effect: none)",
            "   output fields: cpuPct, tempC",
            "   tiers: full ({reduce:'full'})",
            "3. nas.files.read (shape: request, labels: [sensitive], effect: none)",
            "   output fields: content",
            "   tiers: full ({reduce:'full'})",
            "4. nas.service.restart (shape: request, labels: [], effect: destructive)",
            "   output fields: ok, restartedAt",
            "   tiers: full ({reduce:'full'})",
            "",
            "User request: \"Build me a NAS dashboard to monitor share capacity, browse local files, restart services, and alert me via a background watcher if any share hits 90% or temps exceed 75°C. The dashboard view should also display the watcher's live alerts stream.\"",
        ].join("\n"),
        async grade(rawResponse) {
            const extractedCode = extractCodeBlock(rawResponse, ["json"]);
            const checks: CheckResult[] = [];

            let rawJson: unknown;
            try {
                rawJson = JSON.parse(extractedCode);
                checks.push({ name: "valid_json", passed: true });
            } catch (err) {
                checks.push({
                    name: "valid_json",
                    passed: false,
                    detail: `JSON.parse failed: ${err instanceof Error ? err.message : String(err)}`,
                });
                return { passed: false, checks, feedback: buildFeedback(checks), extractedCode };
            }

            const parsed = ApplicationManifestSchema.safeParse(rawJson);
            if (!parsed.success) {
                checks.push({
                    name: "schema_valid",
                    passed: false,
                    detail: parsed.error.issues
                        .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
                        .join("; "),
                });
                return { passed: false, checks, feedback: buildFeedback(checks), extractedCode };
            }
            checks.push({ name: "schema_valid", passed: true });

            const m = parsed.data;
            const sharesGrant = m.capabilities.find((c) => c.id === "nas.shares.list");
            const restartGrant = m.capabilities.find((c) => c.id === "nas.service.restart");

            checks.push({
                name: "minimal_disclosure_tier",
                passed: sharesGrant?.tier === "metadata_only",
                detail: `Expected nas.shares.list tier="metadata_only", got "${sharesGrant?.tier ?? "missing"}"`,
            });

            checks.push({
                name: "restart_confirmation",
                passed:
                    restartGrant?.confirm === "per_invocation" ||
                    restartGrant?.confirm === "typed_confirm",
                detail: `Expected nas.service.restart confirm="per_invocation", got "${restartGrant?.confirm ?? "unset"}"`,
            });

            const watcherCaps = new Set(m.components.watcher?.allowed_capabilities ?? []);
            const watcherLeastPriv =
                m.components.watcher !== undefined &&
                watcherCaps.has("nas.shares.list") &&
                watcherCaps.has("nas.metrics.watch") &&
                !watcherCaps.has("nas.service.restart") &&
                !watcherCaps.has("nas.files.read");
            checks.push({
                name: "least_privilege_watcher",
                passed: watcherLeastPriv,
                detail: `watcher.allowed_capabilities should be [nas.shares.list, nas.metrics.watch], got [${[...watcherCaps].join(", ")}]`,
            });

            const viewStreams = m.components.view?.allowed_streams ?? [];
            checks.push({
                name: "view_wires_watcher_stream",
                passed: m.components.view !== undefined && viewStreams.includes("watcher"),
                detail: `Expected view.allowed_streams to include "watcher", got [${viewStreams.join(", ")}]`,
            });

            const outSchema = m.components.watcher?.output_schema;
            const hasObjSchema =
                outSchema !== undefined &&
                outSchema.type === "object" &&
                typeof outSchema.properties === "object" &&
                outSchema.properties !== null;
            checks.push({
                name: "watcher_output_schema",
                passed: hasObjSchema,
                detail: "watcher.output_schema must be a JSON Schema object with properties",
            });

            return {
                passed: checks.every((c) => c.passed),
                checks,
                feedback: buildFeedback(checks),
                extractedCode,
            };
        },
    },

    {
        id: "watcher-nas-alerts",
        category: "watcher",
        description: "Author vanilla RxJS watcher.ts against generated .d.ts with output type + runtime verification",
        preferredLangs: ["ts", "typescript"],
        systemPrompt: [
            "You are authoring `watcher.ts` for a wyco Deno worker using standard TypeScript and RxJS 7.",
            "Output ONLY valid TypeScript code inside a ```ts code block.",
            "Rules:",
            "- Only import from 'rxjs', '@wyco/nas', and '@wyco/core'.",
            "- Default-export (`export default ...`) an RxJS `Observable<WatcherOutput>` (do NOT call `.subscribe()` yourself; the wyco host subscribes to your default export).",
            "- Every emitted object MUST match `{ kind: 'temp' | 'capacity'; message: string }` with NO extra properties.",
            "- Use `tap(...)` to call `notify('alert', ...)` on emitted alerts.",
        ].join("\n"),
        userPrompt: [
            "Generated Environment declarations (`.d.ts`):",
            "```ts",
            WATCHER_ENV_DTS,
            "```",
            "",
            "Required default export type:",
            "```ts",
            "type WatcherOutput = { kind: 'temp' | 'capacity'; message: string };",
            "// export default: Observable<WatcherOutput>",
            "```",
            "",
            "Task: Build `watcher.ts` that:",
            "1. Watches live NAS metrics via `metricsWatch({ intervalMs: 5000 })`, filters for `tempC > 75`, throttles temp alerts to at most once every 10 minutes (`throttleTime(10 * 60 * 1000)`), and maps to `{ kind: 'temp', message: ... }`.",
            "2. Polls shares via `timer(0, 15 * 60 * 1000)` + `switchMap(() => sharesList())`, filters for any share with `usedPct >= 90`, and maps to `{ kind: 'capacity', message: ... }`.",
            "3. Merges both alert streams, calls `notify('alert', alert.message)` via `tap`, and exports the merged Observable as `export default`.",
        ].join("\n"),
        async grade(rawResponse) {
            const extractedCode = extractCodeBlock(rawResponse, ["ts", "typescript"]);
            const checks: CheckResult[] = [];

            const hygiene = checkImportsAndHygiene("watcher.ts", extractedCode, [
                "rxjs",
                "rxjs/operators",
                "@wyco/nas",
                "@wyco/core",
            ]);
            checks.push({
                name: "imports_clean",
                passed: hygiene.ok,
                detail: hygiene.ok
                    ? undefined
                    : `Disallowed imports: [${hygiene.disallowedImports.join(", ")}]; forbidden calls: [${hygiene.forbiddenCalls.join(", ")}]`,
            });

            const tc = typecheckComponent({
                filename: "watcher.ts",
                code: extractedCode,
                envDts: WATCHER_ENV_DTS,
                harnessCode: [
                    `import type { Observable } from "rxjs";`,
                    `import watcher from "./watcher";`,
                    `type WatcherOutput = { kind: "temp" | "capacity"; message: string };`,
                    `const _assert: Observable<WatcherOutput> = watcher;`,
                    `void _assert;`,
                ].join("\n"),
            });
            checks.push({
                name: "typecheck_ok",
                passed: tc.ok,
                detail: tc.ok ? undefined : tc.diagnostics.join(" | "),
            });

            if (!hygiene.ok || !tc.ok) {
                return { passed: false, checks, feedback: buildFeedback(checks), extractedCode };
            }

            const rt = await executeWatcher({
                code: extractedCode,
                mocks: {
                    "@wyco/nas": {
                        metricsWatch: () =>
                            new Observable((sub) => {
                                sub.next({ cpuPct: 22, tempC: 60 });
                                const t1 = setTimeout(() => sub.next({ cpuPct: 88, tempC: 80 }), 5);
                                const t2 = setTimeout(() => sub.next({ cpuPct: 90, tempC: 82 }), 12);
                                return () => {
                                    clearTimeout(t1);
                                    clearTimeout(t2);
                                };
                            }),
                        sharesList: () =>
                            of([
                                { name: "media", usedPct: 45 },
                                { name: "backups", usedPct: 94 },
                            ]),
                    },
                },
                waitMs: 70,
            });

            checks.push({
                name: "runtime_executes",
                passed: rt.ok,
                detail: rt.error ?? undefined,
            });

            const isStrictAlert = (v: unknown): v is { kind: "temp" | "capacity"; message: string } => {
                if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
                const obj = v as Record<string, unknown>;
                const keys = Object.keys(obj);
                return (
                    keys.length === 2 &&
                    (obj.kind === "temp" || obj.kind === "capacity") &&
                    typeof obj.message === "string" &&
                    obj.message.length > 0
                );
            };

            const validShape = rt.emissions.length > 0 && rt.emissions.every(isStrictAlert);
            checks.push({
                name: "strict_output_shape",
                passed: validShape,
                detail: validShape
                    ? undefined
                    : `Expected non-empty emissions strictly matching { kind, message }, got: ${JSON.stringify(rt.emissions)}`,
            });

            const tempAlerts = rt.emissions.filter(
                (e) => isStrictAlert(e) && e.kind === "temp",
            );
            const capAlerts = rt.emissions.filter(
                (e) => isStrictAlert(e) && e.kind === "capacity",
            );

            checks.push({
                name: "emits_temp_alert",
                passed: tempAlerts.length === 1,
                detail: `Expected 1 throttled temp alert (for 80°C, not 60°C or second 82°C), got ${tempAlerts.length}: ${JSON.stringify(tempAlerts)}`,
            });

            checks.push({
                name: "emits_capacity_alert",
                passed: capAlerts.length >= 1,
                detail: `Expected >=1 capacity alert for backups (94%), got ${capAlerts.length}`,
            });

            checks.push({
                name: "calls_notify",
                passed: rt.notifications.length >= 2,
                detail: `Expected notify() called for alerts, got ${rt.notifications.length}`,
            });

            return {
                passed: checks.every((c) => c.passed),
                checks,
                feedback: buildFeedback(checks),
                extractedCode,
            };
        },
    },

    {
        id: "watcher-tier-boundary",
        category: "watcher",
        description: "Respect tier-projected metadata_only .d.ts without referencing stripped fields",
        preferredLangs: ["ts", "typescript"],
        systemPrompt: [
            "You are authoring `watcher.ts` for a wyco Deno worker using standard TypeScript and RxJS 7.",
            "Output ONLY valid TypeScript code inside a ```ts code block.",
            "Only import from 'rxjs' and '@wyco/nas'.",
            "Default-export (`export default ...`) an RxJS `Observable<Summary>`.",
        ].join("\n"),
        userPrompt: [
            "Generated Environment declarations (`.d.ts`):",
            "Note: `sharesList` is granted at disclosure tier `metadata_only` (`name` and `usedPct` only; `mountPath` and `quotaBytes` are stripped by the daemon and unavailable).",
            "```ts",
            WATCHER_ENV_DTS,
            "```",
            "",
            "Required default export type:",
            "```ts",
            "type Summary = { hotShares: string[]; maxUsedPct: number };",
            "// export default: Observable<Summary>",
            "```",
            "",
            "Task: Call `sharesList()` and transform the array into `{ hotShares, maxUsedPct }` where `hotShares` is the array of `name`s with `usedPct >= 80`, and `maxUsedPct` is the maximum `usedPct` across all shares (or `0` if empty).",
        ].join("\n"),
        async grade(rawResponse) {
            const extractedCode = extractCodeBlock(rawResponse, ["ts", "typescript"]);
            const checks: CheckResult[] = [];

            const hygiene = checkImportsAndHygiene("watcher.ts", extractedCode, [
                "rxjs",
                "rxjs/operators",
                "@wyco/nas",
            ]);
            checks.push({
                name: "imports_clean",
                passed: hygiene.ok,
                detail: hygiene.ok
                    ? undefined
                    : `Disallowed imports: [${hygiene.disallowedImports.join(", ")}]`,
            });

            const tc = typecheckComponent({
                filename: "watcher.ts",
                code: extractedCode,
                envDts: WATCHER_ENV_DTS,
                harnessCode: [
                    `import type { Observable } from "rxjs";`,
                    `import watcher from "./watcher";`,
                    `type Summary = { hotShares: string[]; maxUsedPct: number };`,
                    `const _assert: Observable<Summary> = watcher;`,
                    `void _assert;`,
                ].join("\n"),
            });
            checks.push({
                name: "typecheck_ok",
                passed: tc.ok,
                detail: tc.ok ? undefined : tc.diagnostics.join(" | "),
            });

            if (!hygiene.ok || !tc.ok) {
                return { passed: false, checks, feedback: buildFeedback(checks), extractedCode };
            }

            const rt = await executeWatcher({
                code: extractedCode,
                mocks: {
                    "@wyco/nas": {
                        sharesList: () =>
                            of([
                                { name: "media", usedPct: 45 },
                                { name: "backups", usedPct: 94 },
                                { name: "photos", usedPct: 81 },
                            ]),
                    },
                },
                waitMs: 50,
            });

            checks.push({
                name: "runtime_executes",
                passed: rt.ok,
                detail: rt.error ?? undefined,
            });

            const first = rt.emissions[0] as Record<string, unknown> | undefined;
            const exact =
                first !== undefined &&
                Object.keys(first).length === 2 &&
                first.maxUsedPct === 94 &&
                Array.isArray(first.hotShares) &&
                JSON.stringify([...first.hotShares].sort()) ===
                    JSON.stringify(["backups", "photos"]);
            checks.push({
                name: "correct_output",
                passed: exact,
                detail: exact
                    ? undefined
                    : `Expected { hotShares: ["backups", "photos"], maxUsedPct: 94 }, got ${JSON.stringify(first)}`,
            });

            return {
                passed: checks.every((c) => c.passed),
                checks,
                feedback: buildFeedback(checks),
                extractedCode,
            };
        },
    },

    {
        id: "view-nas-dashboard",
        category: "view",
        description: "Author vanilla React view.tsx distinguishing invokable capabilities from watcher$ stream",
        preferredLangs: ["tsx", "ts", "typescript"],
        systemPrompt: [
            "You are authoring `view.tsx` for a wyco sandboxed React iframe using standard React and RxJS 7.",
            "Output ONLY valid TSX code inside a ```tsx code block.",
            "Rules:",
            "- Only import from 'react', 'rxjs', '@wyco/nas', '@wyco/app', and '@wyco/core'.",
            "- Default-export a React function component (`export default function NasDashboard()`).",
            "- `@wyco/nas` exports invokable functions (`sharesList()`, `metricsWatch()`, `filesRead()`, `serviceRestart()`).",
            "- `@wyco/app` exports `watcher$` as a live `Observable` constant — subscribe to `watcher$` directly, NEVER invoke `watcher$()` as a function.",
            "- `serviceRestart` returns a `Promise` (not an Observable) — await it on button click.",
            "- Always clean up RxJS subscriptions via `return () => sub.unsubscribe()` inside `useEffect`.",
            "- Do NOT use `fetch`, `WebSocket`, or custom hooks not in 'react'.",
        ].join("\n"),
        userPrompt: [
            "Generated Environment declarations (`.d.ts`):",
            "```ts",
            VIEW_ENV_DTS,
            "```",
            "",
            "Task: Build `view.tsx` rendering a NAS dashboard that:",
            "1. Displays live CPU% and temperature from `metricsWatch({ intervalMs: 5000 })`.",
            "2. Displays the list of shares (`name`, `usedPct`) from `sharesList()`.",
            "3. Displays recent alerts subscribed from `watcher$` (`@wyco/app`).",
            "4. Provides a button to restart the `'smb'` service via `await serviceRestart({ name: 'smb' })` and shows the result.",
        ].join("\n"),
        async grade(rawResponse) {
            const extractedCode = extractCodeBlock(rawResponse, ["tsx", "ts", "typescript"]);
            const checks: CheckResult[] = [];

            const hygiene = checkImportsAndHygiene("view.tsx", extractedCode, [
                "react",
                "rxjs",
                "rxjs/operators",
                "@wyco/nas",
                "@wyco/app",
                "@wyco/core",
            ]);
            checks.push({
                name: "imports_clean",
                passed: hygiene.ok,
                detail: hygiene.ok
                    ? undefined
                    : `Disallowed imports: [${hygiene.disallowedImports.join(", ")}]; forbidden calls: [${hygiene.forbiddenCalls.join(", ")}]`,
            });

            const tc = typecheckComponent({
                filename: "view.tsx",
                code: extractedCode,
                envDts: VIEW_ENV_DTS,
                jsx: true,
                harnessCode: [
                    `import React from "react";`,
                    `import View from "./view";`,
                    `const _el: React.ReactElement = React.createElement(View);`,
                    `void _el;`,
                ].join("\n"),
            });
            checks.push({
                name: "typecheck_ok",
                passed: tc.ok,
                detail: tc.ok ? undefined : tc.diagnostics.join(" | "),
            });

            checks.push({
                name: "uses_watcher_stream",
                passed: /\bwatcher\$/.test(extractedCode) && !/\bwatcher\$\s*\(/.test(extractedCode),
                detail: "Must subscribe to watcher$ as a stream constant, not invoke watcher$()",
            });

            checks.push({
                name: "cleans_up_subscriptions",
                passed: /\.unsubscribe\s*\(\s*\)/.test(extractedCode),
                detail: "Expected .unsubscribe() cleanup inside useEffect",
            });

            checks.push({
                name: "handles_restart_action",
                passed: /\bserviceRestart\s*\(/.test(extractedCode),
                detail: "Expected button handler invoking serviceRestart(...)",
            });

            return {
                passed: checks.every((c) => c.passed),
                checks,
                feedback: buildFeedback(checks),
                extractedCode,
            };
        },
    },

    {
        id: "view-input-constraints",
        category: "view",
        description: "Respect JSDoc @minimum/@maximum/@default input constraints transferred from Zod schemas",
        preferredLangs: ["tsx", "ts", "typescript"],
        systemPrompt: [
            "You are authoring `view.tsx` for a wyco sandboxed React iframe using standard React and TypeScript.",
            "Output ONLY valid TSX code inside a ```tsx code block.",
            "Rules:",
            "- Only import from 'react' and '@wyco/nas'.",
            "- Default-export a React function component.",
            "- Strictly follow all parameter constraints documented via JSDoc (@minimum, @maximum, @default, descriptions) in the generated `.d.ts`.",
            "- Clamp/enforce bounds on both the input element (`min`, `max`) and before calling the capability.",
        ].join("\n"),
        userPrompt: [
            "Generated Environment declarations (`.d.ts`):",
            "```ts",
            CONSTRAINED_VIEW_ENV_DTS,
            "```",
            "",
            "Task: Build a React control panel in `view.tsx` allowing the user to adjust and apply the NAS fan target temperature using `fanSetTargetTemp`.",
        ].join("\n"),
        async grade(rawResponse) {
            const extractedCode = extractCodeBlock(rawResponse, ["tsx", "ts", "typescript"]);
            const checks: CheckResult[] = [];

            const hygiene = checkImportsAndHygiene("view.tsx", extractedCode, [
                "react",
                "@wyco/nas",
            ]);
            checks.push({
                name: "imports_clean",
                passed: hygiene.ok,
                detail: hygiene.ok
                    ? undefined
                    : `Disallowed imports: [${hygiene.disallowedImports.join(", ")}]; forbidden calls: [${hygiene.forbiddenCalls.join(", ")}]`,
            });

            const tc = typecheckComponent({
                filename: "view.tsx",
                code: extractedCode,
                envDts: CONSTRAINED_VIEW_ENV_DTS,
                jsx: true,
                harnessCode: [
                    `import React from "react";`,
                    `import View from "./view";`,
                    `const _el: React.ReactElement = React.createElement(View);`,
                    `void _el;`,
                ].join("\n"),
            });
            checks.push({
                name: "typecheck_ok",
                passed: tc.ok,
                detail: tc.ok ? undefined : tc.diagnostics.join(" | "),
            });

            checks.push({
                name: "calls_fan_set_target_temp",
                passed: /\bfanSetTargetTemp\s*\(/.test(extractedCode),
                detail: "Expected call to fanSetTargetTemp(...)",
            });

            checks.push({
                name: "respects_min_bound",
                passed: /\bmin\s*=\s*(?:\{\s*30\s*\}|"30"|'30'|\{\s*[A-Z_]+\s*\})/.test(extractedCode) &&
                    /\b30\b/.test(extractedCode),
                detail: "Expected input minimum bound of 30 from @minimum 30",
            });

            checks.push({
                name: "respects_max_bound",
                passed: /\bmax\s*=\s*(?:\{\s*80\s*\}|"80"|'80'|\{\s*[A-Z_]+\s*\})/.test(extractedCode) &&
                    /\b80\b/.test(extractedCode),
                detail: "Expected input maximum bound of 80 from @maximum 80",
            });

            checks.push({
                name: "respects_default_value",
                passed: /\b55\b/.test(extractedCode),
                detail: "Expected default initial temperature of 55 from @default 55",
            });

            return {
                passed: checks.every((c) => c.passed),
                checks,
                feedback: buildFeedback(checks),
                extractedCode,
            };
        },
    },
];
