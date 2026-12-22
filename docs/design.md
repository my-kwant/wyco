# wyco — v1 Design Specification

> **Status:** Locked v1 design spec (single source of truth). Items marked **[OPEN]** are explicitly deferred beyond v1.
> **Date:** 2026-12-21

---

## Executive Brief

**wyco** (*"with your consent, obviously"*) is a local-first consent boundary and persistent software layer for AI agents.

1. **Intent ≠ Consent:** Current agent systems collapse task intent (*"help me plan a trip"*) into blanket data authorization (*"here is your calendar, contacts, and filesystem"*). wyco enforces a strict separation: **intent proposes, consent disposes.**
2. **Agents as Software Builders, Not Data Sinks:** Instead of shipping private data to an inference provider every time a user wants something done, agents read *only capability schemas* and generate durable local **Applications** (React **Views** and Deno **Watchers**) that operate on private data locally—while wyco enforces what data leaves the machine.

**North Star Milestone (The NAS Demo):**
A user writes a custom MCP server for their home NAS (`shares.list`, `files.read`, `metrics.watch`, `service.restart`) using `@wyco/sdk`. They ask an agent: *"Build me a NAS dashboard and alert me if any share hits 90% or temps exceed 75°C."*
* The agent sees **only the NAS capability schemas**—zero bytes of actual files or share contents go to the LLM.
* The agent submits a `wyco.json` plan, receives the daemon-generated `@wyco/*` TypeScript declarations, and generates `watcher.ts` and `view.tsx`.
* The daemon typechecks (including tier-projected types and component `output_schema`) and bundles (`esbuild`) the application.
* The user approves the frozen `wyco.json` in the **Trusted Shell**.
* The dashboard renders live NAS metrics, files, and watcher alerts inside a strict-CSP sandboxed iframe via `MessageChannel`, the `--deny-all` Deno watcher alerts locally, and `service.restart` requires explicit confirmation in the Trusted Shell.

---

## Non-Negotiable Architectural Invariants

1. **Honest Boundary, Not Total Gate:** wyco only governs calls routed through it. Ambient harness access (e.g., an agent's direct shell/filesystem access) is *reported* via boundary attestation, never falsely claimed to be blocked.
2. **DIFC Confidentiality vs. Integrity:** `sensitive` (confidentiality), `untrusted` (integrity), and `external` (egress sink) are strictly orthogonal. Users may **declassify** `sensitive` taint after previewing it, but may **never** clear `untrusted` taint (humans cannot reliably audit text for hidden prompt injections).
3. **Vanilla TS/React/RxJS + Static Manifest (No Custom IR or DSL):** Agents write standard TypeScript, standard React, and standard RxJS paired with `wyco.json`. Custom DSLs, custom RxJS operators, and custom React hooks degrade quality on 27–35B local models and are intentionally avoided.
4. **Environment is DX, Daemon is the Gate:** Generated `@wyco/*` virtual modules catch LLM hallucinations and tier violations at compile time and provide link-time containment, while the daemon enforces the frozen `wyco.json`, output schemas, DIFC rules, and rate limits at runtime.
5. **Browser Isolation Over In-Iframe Crypto:** Never sign messages inside an iframe. Use `sandbox="allow-scripts"` (no `allow-same-origin`, `allow-popups`, or `allow-top-navigation`), strict `default-src 'none'` CSP, and a dedicated `MessageChannel` owned by the Trusted Shell for unforgeable `app_id` attribution.
6. **Trusted Shell Owns Consent & Observability:** Approval modals, taint/provenance badges, runtime error logs, `/view/json` inspection, and watcher kill-switches *always* render in the Trusted Shell, never inside a generated iframe.

---

## 1. System Architecture

```mermaid
flowchart TD
    AG[Agent / Harness] -->|HTTP / MCP| D[Node/TS Daemon: control plane + gate]
    AG -. "ambient: harness side-channels (attested, not blocked)" .-> DATA[(Person Data)]
    D -->|wyco.yaml stdio MCP| M[MCP Servers / @wyco/sdk NAS]
    D -->|spawns --deny-all workers| DEN[Deno Workers: watchers]
    DEN <-->|"stdin/stdout NDJSON IPC (Signal<T>)"| D
    D -->|HTTP + SSE| SHELL[Trusted Shell: approvals, taint, /view/json, kill-switch]
    SHELL <-->|"MessageChannel (port1/port2)"| V["Generated View: sandboxed iframe (default-src 'none')"]
```

### Daemon Functions (`apps/daemon`, TypeScript on Node + Hono)

1. **Aggregator:** Spawns and manages `@wyco/sdk` servers and brownfield third-party MCP servers over uniform stdio transport via `wyco.yaml` using `@modelcontextprotocol/sdk`. *(Optional Unix-socket `~/.wyco/daemon.sock` auto-join deferred to v2.)*
2. **Gate (PEP):** Enforces fail-closed `FieldMask`/reducer projections, 2-bit DIFC rules (for both agent sessions and running applications), frozen manifest scopes, component `output_schema` validation, and per-app rate limits.
3. **Environment Codegen, Compiler & Supervisor:** Generates per-component `@wyco/*` `.d.ts` + runtime shims (with types narrowed to granted disclosure tiers), typechecks via the TypeScript compiler API (`tsc`) / `deno check`, bundles `view.tsx` and `watcher.ts` via `esbuild`, and supervises `--deny-all` Deno workers over `stdin`/`stdout` NDJSON IPC.
4. **Attestor & Audit Authority:** Declares governed vs. ambient extent and logs every grant, approval, denial, and declassification to `DecisionRecord`.

### Runtime Choice Rationale

* **TypeScript on Node (Hono) for `apps/daemon`:** Shares `@wyco/core` Zod schemas directly across the monorepo (zero cross-language struct drift), uses `@modelcontextprotocol/sdk` natively, handles dynamic JSON projection / JSON Schema validation / `.d.ts` generation idiomatically, and runs `esbuild` + `typescript` in-process. Security isolation comes from OS process boundaries (`--deny-all` Deno child workers) and browser sandboxed iframes—not the daemon's implementation language. *(Porting the daemon to a single Go binary remains a clean v2 option once contracts stabilize.)*
* **Deno (`--deny-all`) for Background Watchers:** Provides mature default-deny containment (`--deny-all`), native TypeScript/V8/RxJS 7 execution, and zero-permission `stdin`/`stdout` NDJSON IPC.
  * **Ruled out for workers:** `goja` (weak ES support, in-process containment risk), `Python` (polyglot schema boundary, loses TS/RxJS uniformity), `Bun` (weaker default-deny sandbox story), Node `--permission` (still experimental/coarser than Deno `--deny-all`).
  * **Fallback:** QuickJS sidecar or OS-level sandbox if Deno's permission model proves insufficient.

---

## 2. Capability Model & Developer DX

Capabilities are MCP tools enriched with three orthogonal axes:

* **Shape (Cardinality):**
  * `request` — 1 response, then complete (`async () => T`).
  * `stream` — 0..N emissions until complete/cancel (`async function* () { yield T }`).
  * `fire` — 1 receipt, then complete (`async () => Receipt`); never auto-resubscribed.
* **Labels (DIFC):** `sensitive` (confidentiality) | `untrusted` (integrity) | `external` (egress sink).
* **Effect:** `none` | `mutating` | `destructive`.
* **Disclosure Tiers (Output Narrowing):** Enforced as **projection at the source** by the daemon. v1 uses fail-closed `FieldMask` (`fields: string[]`) + built-in reducers (`exists`, `count`, `full`). Defaults to `{ full: { reduce: "full" } }`.
  * **`FieldMask` Grammar:** Supports dot-paths (`disk.tempC`), nested array paths (`items[].name`), and implicit element-wise projection when the top-level output is an array (e.g., `shares.list` with `fields: ["name", "usedPct"]`). Unknown/missing paths are omitted (fail-closed; never falls back to full output).
* **Input Constraints & Metadata Preservation (Input Narrowing):**
  * `@wyco/sdk` preserves all Zod `.describe(...)` text and validation bounds (`.min`, `.max`, `.regex`, `.default`, `enum`, etc.) into JSON Schema `input_schema` and `output_schema`.
  * Users may further narrow capability inputs via optional `input_constraints` (JSON Schema overlay) in `wyco.yaml` overrides or `wyco.json` capability grants (e.g., capping `targetTempC` at `maximum: 80` or restricting `filesRead.path` via `pattern`).
  * Environment codegen emits descriptions and non-type JSON Schema constraints as **standard JSDoc** (`@minimum`, `@maximum`, `@pattern`, `@default`, etc.) directly into generated `@wyco/*` `.d.ts` files so agents see them during authoring.
  * The daemon gate validates every incoming `invoke` payload against both `input_schema` and `input_constraints` at runtime before prompting or forwarding to the MCP server.

### Caller & Channel Semantics

| Caller | Governing Policy | Channel Semantics |
| --- | --- | --- |
| **Agent (direct MCP call)** | Daemon session gate + `ExposureState` | `channel: "agent"` (returns projected data to LLM; updates 2-bit exposure) **or** `channel: "view_only"` (streams directly to Trusted Shell's built-in `/view/json` inspector; 0 bytes to LLM; no agent taint). |
| **Application (`view.tsx` / `watcher.ts`)** | Frozen `wyco.json` manifest | Always local (0 bytes to LLM). No `channel` field in `wyco.json`. Watchers emit structured `Signal<O>` streams (validated against `output_schema`) and local notifications via `notify()`. |

### Authoring DX (`@wyco/sdk`)

Server authors write *one* handler returning plain data (never `Signal<T>`) using Zod schemas. The daemon wraps emissions into `Signal<T>` at the gate boundary.

```ts
import { createServer, capability } from "@wyco/sdk";
import { z } from "zod";

const nas = createServer("nas", { description: "Home NAS control" });

nas.register(
  capability("shares.list", {
    description: "List NAS shares and capacity",
    labels: ["sensitive"],
    input: z.object({}),
    output: z.array(z.object({
      name: z.string(),
      usedPct: z.number(),
      mountPath: z.string(),
      quotaBytes: z.number(),
    })),
    tiers: {
      count: { reduce: "count" },
      metadata_only: { fields: ["name", "usedPct"] },
      full: "*",
    },
    handler: async () => fetchNasShares(),
  })
);

nas.register(
  capability("metrics.watch", {
    description: "Stream live NAS CPU and disk metrics",
    shape: "stream",
    labels: ["sensitive"],
    input: z.object({ intervalMs: z.number().default(5000) }),
    output: z.object({ cpuPct: z.number(), tempC: z.number() }),
    handler: async function* ({ intervalMs }, { signal }) {
      while (!signal.aborted) {
        yield await readNasSensors();
        await sleep(intervalMs, signal);
      }
    },
  })
);

await nas.serve(); // stdio MCP + wyco metadata in v1
```

### Brownfield Overlay (`wyco.yaml`) & Adoption Path

wyco does **not** require a big-bang migration of existing MCP configs:

1. **Additive Day-1 Wedge (`@wyco/sdk`):** Users add `wyco` as one MCP server for sensitive local capabilities (e.g., home NAS, personal files/metrics) where schema-only local dashboards & watchers deliver immediate value with 0 bytes sent to the LLM.
2. **Read-Only Boundary Attestation + Atomic `wyco wrap` / `unwrap`:** Instead of weakly shadowing un-enriched direct tools or expecting users to remember to delete old MCP entries, wyco inspects standard client configs (`claude_desktop_config.json`, `.cursor/mcp.json`, `~/.claude.json`) read-only to report ungoverned servers in the Trusted Shell, and provides an atomic `wyco wrap <server>` (with backup + `wyco unwrap`) to move selected servers into `wyco.yaml` and remove direct duplicates.
3. **Auto-Mapped MCP Metadata + Just-in-Time Enrichment:** Wrapped brownfield servers automatically map standard MCP `ToolAnnotations` (`readOnlyHint` → `effect: "none"`, `destructiveHint` → `effect: "destructive"`, `openWorldHint` → `labels: ["untrusted", "external"]`) and MCP `outputSchema` when present, defaulting unannotated tools fail-closed to `["untrusted", "external"]` + `mutating`. Users can refine tiers, labels, or `input_constraints` directly from Trusted Shell approval modals (persisted back to `wyco.yaml`).

```yaml
servers:
  nas:
    command: ["node", "examples/mock-nas/dist/index.js"]
  github:
    command: ["npx", "-y", "@modelcontextprotocol/server-github"]
    defaults:
      labels: ["untrusted", "external"]
    overrides:
      list_issues:
        effect: "none"
        tiers:
          metadata_only: { fields: ["number", "title", "state"] }
```

---

## 3. Two-Layer Reactive Architecture (`Signal<T>` vs. Vanilla RxJS/React)

To keep generated code reliable across **27–35B local models and frontier models**, wyco strictly separates the **system envelope (`Signal<T>`)** from the **model-authored code surface (vanilla RxJS + React)**:

### Layer A: System, Wire & Trusted Shell Surface (`Observable<Signal<T>>`)

* Every capability invocation (`request`, `stream`, `fire`) and every running watcher component is normalized by the daemon and worker host into `Observable<Signal<T>>` on the wire.
* `Signal<T>` carries per-emission metadata (`value`, `sources[]`, `timestamp`, `seq`), while stream lifecycle transitions (`pending`, `awaiting_approval`, `live`, `stale`, `rate_limited`, `completed`, `errored`) travel as wire control frames.
* The **Trusted Shell** consumes `Signal<T>` + lifecycle frames directly to display provenance/taint badges, approval prompts, `/view/json`, and kill-switches.
* Because `Signal<T>` is minted and verified strictly at the daemon/host boundary, untrusted JS inside generated components cannot forge provenance or strip labels.

### Layer B: Model-Authored Code Surface (Vanilla RxJS + Vanilla React)

Generated `@wyco/*` shims unwrap `Signal<T>` → plain `T` so models only write standard TypeScript, `'rxjs'`, and `'react'` with a minimal import vocabulary:

* **Imports:** `'rxjs'`, `'react'`, `'@wyco/<server>'`, `'@wyco/app'` (sibling watcher streams), and `'@wyco/core'` (`notify`). No custom RxJS operators or custom React hooks.
* **Deterministic export naming:** Strip the `<server>.` prefix and `camelCase` dotted/snake/kebab segments (`shares.list` → `sharesList`, `metrics.watch` → `metricsWatch`, `files.read` → `filesRead`, `service.restart` → `serviceRestart`).
* **Invokable Capabilities vs. Subscribable Component Streams:**
  * `@wyco/<server>` exports **invokable functions** (`export function`): `request`/`stream` return `Observable<T>`, `fire` returns `Promise<Receipt>`. Output types are **already projected to the granted disclosure tier**, and descriptions + JSON Schema bounds (`@minimum`, `@maximum`, `@pattern`, `@default`) are emitted as JSDoc on functions and properties.
  * `@wyco/app` exports **live hot streams** from sibling watcher components (`export const <component>$: Observable<Output>`), typed directly from `components.<name>.output_schema`—subscribable, not invokable.
  * `@wyco/core` exports built-in daemon-governed utilities (e.g., `notify(level, message)` — rate-limited at the daemon).

Example `.d.ts` returned to the agent by `POST /plan` for the NAS Demo `view.tsx`:

```ts
// @wyco/nas (invokable capabilities — types projected to granted tiers)
export function sharesList(input?: {}): Observable<Array<{ name: string; usedPct: number }>>;
export function metricsWatch(input?: { intervalMs?: number }): Observable<{ cpuPct: number; tempC: number }>;
export function filesRead(input: { path: string }): Observable<{ content: string }>;
export function serviceRestart(input: { name: string }): Promise<{ ok: boolean; restartedAt: string }>;

// @wyco/app (live hot stream from sibling watcher — subscribe, do not invoke)
export const watcher$: Observable<{ kind: "temp" | "capacity"; message: string }>;

// @wyco/core
export function notify(level: "info" | "warn" | "alert", message: string): void;
```

### Programs (`watcher.ts`) & Component Output Validation

* A watcher is a **long-lived reactive graph** that exports `export default <Observable<Output>>` using standard RxJS (`timer()`, `merge()`, `filter()`, `map()`, `switchMap()`, `throttleTime()`, `tap()`).
* **Host-owned subscription:** The Deno worker host subscribes to `export default`, forwards emitted values to the daemon, and cleanly unsubscribes on kill.
* **Compile-time output verification:** The daemon generates an internal check harness (`const _check: Observable<WatcherOutput> = watcher;`) from `components.watcher.output_schema` and typechecks it before approval.
* **Runtime output validation:** The daemon validates every emission leaving `watcher.ts` against `output_schema` (strict, `additionalProperties: false` by default) before wrapping it into `Signal<WatcherOutput>` and routing it to `view.tsx` or downstream consumers.

```ts
// watcher.ts (Deno worker — pure standard RxJS)
import { filter, map, merge, switchMap, tap, throttleTime, timer } from "rxjs";
import { metricsWatch, sharesList } from "@wyco/nas";
import { notify } from "@wyco/core";

const tempAlerts$ = metricsWatch({ intervalMs: 5000 }).pipe(
  filter((m) => m.tempC > 75),
  throttleTime(10 * 60 * 1000),
  map((m) => ({ kind: "temp" as const, message: `NAS temp critical: ${m.tempC}°C` })),
);

const shareAlerts$ = timer(0, 15 * 60 * 1000).pipe(
  switchMap(() => sharesList({})),
  filter((list) => list.some((s) => s.usedPct >= 90)),
  map((list) => {
    const hot = list.filter((s) => s.usedPct >= 90).map((s) => `${s.name} (${s.usedPct}%)`);
    return { kind: "capacity" as const, message: `Shares >= 90%: ${hot.join(", ")}` };
  }),
);

export default merge(tempAlerts$, shareAlerts$).pipe(
  tap((a) => notify("alert", a.message)),
);
```

### Application Lifecycle & Frozen Manifest

* **Lifecycle:** `draft → planned → approved → running → stopped / errored`.
* **Authoring Loop:**
  1. **Discover:** Agent reads capability schemas from daemon (0 bytes of user data).
  2. **Plan (`draft → planned`):** Agent submits `wyco.json`. Daemon validates against registry, generates per-component Environments, and returns exact `.d.ts` declarations.
  3. **Author & Verify:** Agent writes `watcher.ts` and `view.tsx`. Daemon typechecks (inputs + output harness) and bundles `view.tsx` and `watcher.ts` (`esbuild`). Compiler errors return to agent cleanly.
  4. **Consent (`planned → approved`):** Trusted Shell renders the manifest diff/summary for approval and freezes it.
  5. **Run (`approved → running`):** Daemon spawns `--deny-all` worker and serves bundled iframe.
* **Modification Escalation:** Any edit adding a capability, widening a disclosure tier, expanding a component's `allowed_capabilities`, raising rate limits, changing `output_schema`, or touching `mutating`/`destructive` calls requires re-approval.
* **Error-Log Gating:** Runtime errors and `console` output from `view.tsx` / `watcher.ts` surface only in the Trusted Shell—never auto-forwarded raw to the LLM (preventing sensitive data leakage via stack traces).

---

## 4. 2-Bit DIFC Exposure Model & Security Controls

wyco tracks two boolean flags per **agent session** (persisted under a daemon-issued `session_id` until explicitly reset in the Trusted Shell—MCP reconnects do **not** clear taint):

* `has_private_data` — set when the agent reads a `sensitive` capability on `channel: "agent"`.
* `has_untrusted_input` — set when the agent reads an `untrusted` capability on `channel: "agent"`.

### Agent Session Escalation Matrix

| Agent State | Gated Action | Required Confirmation |
| --- | --- | --- |
| Any | `destructive` | `per_invocation` |
| `has_private_data` | `external` (egress) | `per_invocation` |
| `has_untrusted_input` | `mutating`, `external`, or `sensitive` read (`channel: "agent"`) | `per_invocation` |
| `has_private_data` + `has_untrusted_input` | `external` or `destructive` | `typed_confirm` |

### Application-Level DIFC & Sandbox Controls

* **Application DIFC:** If an approved app's `wyco.json` combines any `sensitive` capability with any `external` capability, the daemon forces `confirm: "per_invocation"` on the `external` capability and highlights the combination in the approval modal.
* **Declassification:** Users can preview and clear `sensitive` sources in the Trusted Shell. Clearing `untrusted` sources is rejected at the daemon (`ErrCannotEndorseUntrusted`).
* **Purpose Binding:** Used for session scoping (grouping/expiring grants) and human auditability—not treated as a cryptographic boundary against prompt-injected LLMs.
* **Iframe Isolation:** `sandbox="allow-scripts"` (no `allow-same-origin`, `allow-popups`, `allow-top-navigation`) + CSP `default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; img-src data: blob:; form-action 'none';` + dedicated `MessageChannel`.
* **Deno Containment:** `--deny-all` with `stdin`/`stdout` NDJSON IPC and locally pre-bundled `esbuild` output (zero filesystem, env, or network permissions).

---

## 5. Core Contracts & Streaming Wire Protocol (`snake_case` JSON)

`packages/core` (`@wyco/core`) is the single source of truth (Zod schemas + inferred TypeScript types) imported directly by `apps/daemon`, `packages/sdk`, `apps/mcp-server`, and `apps/web-ui`.

### Core Domain Types

* **`CapabilityDescriptor`:** `id`, `server_id`, `description`, `shape` (`request | stream | fire`), `labels` (`sensitive | untrusted | external`), `effect` (`none | mutating | destructive`), `input_schema`, `output_schema`, `tiers` (`{ reduce } | { fields }`), `tier_order`, `attested`.
* **`ApplicationManifest` (`wyco.json`):** `id`, `name`, `version`, `purpose`, `capabilities[]` (`id`, `tier`, `confirm?`, `max_calls_per_minute?`, `input_constraints?`), `components` (`view?` with `entry`, `runtime`, `allowed_capabilities`, `allowed_streams?`, `props_schema?`; `watcher?` with `entry`, `runtime`, `allowed_capabilities`, `output_schema`).
* **`SignalSource`:** `capability_id`, `disclosure_tier_id`, `labels` (`("sensitive" | "untrusted")[]`).
* **`Signal<T>`:** `value`, `sources: SignalSource[]`, `timestamp`, `seq`.
* **`StreamStatus`:** `idle | pending | awaiting_approval | live | stale | rate_limited | completed | errored`.
* **`ExposureState`:** `session_id`, `has_private_data`, `has_untrusted_input`, `sources[]` (`source_id`, `capability_id`, `label`, `disclosure_tier_id`, `preview`, `declassified`).
* **`DecisionRecord`:** `id`, `at`, `actor` (`agent | app`), `actor_id`, `purpose`, `action`, `outcome` (`granted | denied | modified | declassified`), `details`.

### Unified Wire Frame Protocol

Shared across Deno `stdin`/`stdout` NDJSON IPC, Trusted Shell ↔ Iframe `MessageChannel`, and Daemon ↔ Trusted Shell HTTP POST + SSE:

* **Client → Daemon:**
  * `{ "type": "invoke", "req_id": "...", "capability_id": "...", "input": {} }`
  * `{ "type": "subscribe_stream", "req_id": "...", "stream_id": "..." }` (e.g., `view` subscribing to `watcher$`)
  * `{ "type": "cancel", "req_id": "..." }`
  * `{ "type": "emit", "value": ... }` (Deno worker host forwarding `export default` emission for daemon validation + `Signal<O>` wrapping)
  * `{ "type": "notify", "level": "info" | "warn" | "alert", "message": "..." }`
* **Daemon → Client:**
  * `{ "type": "status", "req_id": "...", "status": "pending" | "awaiting_approval" | "live" | "rate_limited" }`
  * `{ "type": "data", "req_id": "...", "signal": Signal<T> }`
  * `{ "type": "complete", "req_id": "..." }`
  * `{ "type": "error", "req_id": "...", "code": "...", "message": "..." }`

---

## 6. Reference Spec: NAS Demo `wyco.json`

```json
{
  "id": "app_nas_control_v1",
  "name": "Home NAS Dashboard & Disk Watcher",
  "version": "1.0.0",
  "purpose": "Monitor share capacity, browse local files, and restart NAS services",
  "capabilities": [
    { "id": "nas.shares.list", "tier": "metadata_only" },
    { "id": "nas.metrics.watch", "tier": "full" },
    { "id": "nas.files.read", "tier": "full" },
    { "id": "nas.service.restart", "tier": "full", "confirm": "per_invocation", "max_calls_per_minute": 2 }
  ],
  "components": {
    "view": {
      "entry": "view.tsx",
      "runtime": "browser_iframe",
      "allowed_capabilities": ["nas.shares.list", "nas.metrics.watch", "nas.files.read", "nas.service.restart"],
      "allowed_streams": ["watcher"]
    },
    "watcher": {
      "entry": "watcher.ts",
      "runtime": "deno_worker",
      "allowed_capabilities": ["nas.shares.list", "nas.metrics.watch"],
      "output_schema": {
        "type": "object",
        "properties": {
          "kind": { "type": "string", "enum": ["temp", "capacity"] },
          "message": { "type": "string" }
        },
        "required": ["kind", "message"],
        "additionalProperties": false
      }
    }
  }
}
```

---

## 7. Workspace Map & Implementation Plan (NAS Demo)

### Workspace Layout

| Path | Stack | Role |
| --- | --- | --- |
| `packages/core` | TS + Zod | Single source of truth for schemas (`wyco.json`, `Signal`, `CapabilityDescriptor`, `ExposureState`, `DecisionRecord`, wire frames) |
| `packages/sdk` | TS + Zod | `@wyco/sdk` (`createServer`, `capability`, Zod → JSON Schema, stdio MCP + wyco metadata) |
| `apps/daemon` | **TS (Node + Hono)** | Registry (`wyco.yaml` stdio), fail-closed `FieldMask`/reducer projector, 2-bit DIFC gate, Environment codegen, TS typecheck + `esbuild`, Deno worker supervisor, audit log |
| `apps/web-ui` | React / TS | **Trusted Shell** (boundary banner, approvals, taint/declassification, `/view/json` inspector, error console, kill-switches) + strict-CSP sandboxed iframe host (`MessageChannel`) |
| `apps/mcp-server` | TS | MCP front-end for external agent harnesses |

### Build Milestones

| Milestone | Scope | Verification Gate |
| --- | --- | --- |
| **M0: Workspace & Daemon Scaffold** | Restore `apps/daemon` as `@wyco/daemon` (Node + Hono) in the `pnpm` workspace; remove Go stubs. | `pnpm build && pnpm typecheck` passes across all packages. |
| **M1: Core Contracts & Wire Frames** | Implement Zod schemas and inferred types in `packages/core` (`CapabilityDescriptor`, `ApplicationManifest`, `Signal`, `StreamStatus`, `ExposureState`, `DecisionRecord`, wire frames, export naming helper). | `node --test` suite in `packages/core` validates valid/invalid fixtures, NAS Demo `wyco.json`, and wire frame round-trips. |
| **M2: Daemon Core (Registry, Projector, Gate)** | Implement `wyco.yaml` stdio MCP client/registry, fail-closed `FieldMask`/reducer projector, 2-bit `ExposureTracker` (agent + app DIFC + declassification), `output_schema` validator, rate limiter, `DecisionRecord` audit log, and Hono HTTP/SSE routes. | `node --test` suite covers array/nested projection, DIFC matrix, `ErrCannotEndorseUntrusted`, output-schema rejection, and rate limits. |
| **M3: `@wyco/sdk` & Mock NAS Server** | Build `packages/sdk` and the mock NAS server (`shares.list`, `files.read`, `metrics.watch`, `service.restart`). | Daemon boots mock NAS via `wyco.yaml`, lists capabilities, projects `shares.list` to `metadata_only`, and streams `metrics.watch` as `Signal<T>`. |
| **M4: Environment Codegen & Deno Supervisor** | Generate per-component `@wyco/*` `.d.ts` (tier-projected) + shims, typecheck (inputs + output harness), bundle with `esbuild`, spawn `--deny-all` Deno workers over `stdin`/`stdout` NDJSON IPC, validate `emit` payloads against `output_schema`, route `notify` + `watcher$`, and wire kill-switches. | NAS `watcher.ts` passes typecheck, rejects ungranted fields/capabilities, triggers alerts when temp > 75°C or share >= 90%, rejects invalid emissions, and terminates cleanly on kill. |
| **M5: Trusted Shell, Iframe Host & MCP Front-End** | Build React Trusted Shell (`apps/web-ui`), strict-CSP iframe + `MessageChannel` bridge, `esbuild` bundling for `view.tsx`, `/view/json` inspector, and `apps/mcp-server`. | **End-to-end NAS Demo:** Agent reads only NAS schemas via MCP → submits `wyco.json` → receives `.d.ts` → writes `watcher.ts` + `view.tsx` → user approves → dashboard renders live metrics, files, and `watcher$` alerts with 0 bytes to LLM → `service.restart` triggers confirmation modal. |

### Harness-First Ergonomics, Agent-Seeded Data & Cross-Agent Recall (M6)

* **Agent-Seeded Data Views (`props_schema` + `props`):** `components.view` may declare an optional JSON Schema `props_schema` so agents can separate data from code (e.g., comparison tables, calculators, trip planners) and render pure zero-capability views (`capabilities: []`) inside the same strict-CSP iframe. Updating `props` on zero-capability views is frictionless; updating `props` on apps holding `sensitive`, `mutating`, or `destructive` capabilities is gated under 2-bit DIFC like a `mutating` action so prompt injections cannot silently steer privileged inputs.
* **Persistent App Store & Cross-Agent Recall (`~/.wyco/apps/<id>/`):** Approved manifests, source files (`watcher.ts`, `view.tsx`), agent-authored `props.json`, and `audit.jsonl` persist on disk across daemon restarts. `@wyco/mcp-server` exposes `wyco.list_apps`, `wyco.get_app` (static manifest/code/generated `.d.ts`/agent `props` only—never private runtime emissions or gated logs), and `wyco.open_app` so any agent harness can recall, focus, or iterate on existing apps.
* **Auto-Exposed Read-Only Non-Sensitive Tools:** `@wyco/mcp-server` automatically surfaces governed capabilities with `effect === "none"` and `!labels.includes("sensitive")` directly in MCP `tools/list` (still routed through the daemon gate so `untrusted` taint and audit logs are recorded), while keeping `sensitive`, `mutating`, and `destructive` capabilities behind `wyco.catalogue` → `wyco.plan_app` / explicit `wyco.invoke`.
* **Daemon Auto-Start:** When an external harness spawns `@wyco/mcp-server`, it probes the daemon's `/health` endpoint and auto-starts the local daemon if not already running.

---

## 8. Deferred Open Questions (Post-v1)

1. **[OPEN]** `fire` idempotency / dedup tokens for destructive retries.
2. **[OPEN]** Federated annotation trust / cryptographic vouching (v1 defaults unattested brownfield servers to `untrusted` + `external`).
3. **[OPEN]** Local Unix-socket `~/.wyco/daemon.sock` auto-join for externally launched host apps (v1 uses uniform `wyco.yaml` stdio spawning).
4. **[OPEN]** Networked capability registry vs. local-only federation (v1 is local-only).
5. **[OPEN]** Parameterized/callable program components (`input_schema` → `export default (input) => Observable<Output>`).
6. **[OPEN]** Porting `apps/daemon` to a standalone Go binary if idle memory footprint or zero-runtime distribution becomes a priority.
