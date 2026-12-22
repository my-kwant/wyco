# wyco — v1 Design Specification

> **Status:** Locked v1 baseline with the agent release policy in §4 (M6.5) and a planned M7 extension in §7. Items marked **[OPEN]** are explicitly deferred beyond v1.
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
2. **DIFC Confidentiality vs. Integrity:** `sensitive` (confidentiality), `untrusted` (integrity), and `external` (egress sink) are strictly orthogonal. Labels are never cleared. A user may **release** one exact `sensitive` payload to an agent after previewing it (§4), which does not change the label on its source. Nobody can mark `untrusted` data as trusted (humans cannot reliably audit text for hidden prompt injections).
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
2. **Gate (PEP):** Enforces fail-closed `FieldMask`/reducer projections, the direct agent call policy and release requests (§4), application DIFC rules, frozen manifest scopes, component `output_schema` validation, and per-app rate limits.
3. **Environment Codegen, Compiler & Supervisor:** Generates per-component `@wyco/*` `.d.ts` + runtime shims (with types narrowed to granted disclosure tiers), typechecks via the TypeScript compiler API (`tsc`) / `deno check`, bundles `view.tsx` and `watcher.ts` via `esbuild`, and supervises `--deny-all` Deno workers over `stdin`/`stdout` NDJSON IPC.
4. **Attestor & Audit Authority:** Declares governed vs. ambient extent and logs every grant, approval, denial, and release to `DecisionRecord`.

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
| **Agent (direct MCP call)** | Direct agent call policy (§4) | `channel: "agent"` (returns projected data to LLM; `sensitive` results only through an approved release request) **or** `channel: "view_only"` (sends the result directly to Trusted Shell's built-in `/view/json` inspector; `effect: "none"` only; 0 bytes to LLM). |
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
* **Modification Escalation (v1 baseline, superseded for M7 by §7):** Any edit adding a capability, widening a disclosure tier, expanding a component's `allowed_capabilities`, raising rate limits, changing `output_schema`, or touching `mutating`/`destructive` calls requires re-approval.
* **Error-Log Gating:** Runtime errors and `console` output from `view.tsx` / `watcher.ts` surface only in the Trusted Shell—never auto-forwarded raw to the LLM (preventing sensitive data leakage via stack traces).

---

## 4. Agent Release Policy, Application DIFC & Security Controls

> **Status:** Implemented in M6.5 (§7). It replaces the v1 session-exposure model.

wyco governs direct agent calls and running applications differently, because it controls different things in each case:

* **Direct agent calls.** wyco sees only the calls routed through it. It cannot see the model's context or the harness's other tools, so it does not track what an agent has been exposed to. It decides each time data would leave the daemon.
* **Applications.** Every input and output of a sandboxed component passes through the daemon, so information-flow rules can be enforced over the whole application.

### Direct Agent Call Policy

The decision depends only on the capability's labels and effect, the requested channel, and the user's configured access. It never depends on session history. When several rows apply, the strictest wins.

| Direct agent call | Default | What the user sees |
| --- | --- | --- |
| Read with no `sensitive` or `external` label | Allow | Audit entry only |
| `sensitive` read, `channel: "view_only"` | Allow | Result in `/view/json`; 0 bytes to the agent |
| `sensitive` read, `channel: "agent"` | Release request | Exact projected payload, before the agent receives it |
| `external` | `per_invocation` | Exact input, before it is sent |
| `mutating` | `per_invocation` | Exact input, before it runs |
| `destructive` | `typed_confirm` | Exact input, before it runs |

* **Running and releasing are separate decisions.** A call that is both `external` and `sensitive` needs its input approved before it runs and its result released afterwards. Approving the first does not imply the second.
* **`view_only` is limited to `effect: "none"`.** It changes where a result goes, not what a call does. An `external` read on this channel still needs its input approved.
* **`untrusted` results are marked, not gated.** The label travels with the result so the harness can treat it as data. wyco does not claim to contain what a model does after reading it.
* **User overrides.** In a tool's `wyco.yaml` override, the user may set `agent_access: deny`, or `agent_access: { allow_tiers: [...] }` to skip both decisions for those tiers. Allowing a `sensitive` tier releases later results without a preview, and the shell lists every such setting. The daemon refuses to start if a `destructive` capability is allowed. Agents cannot propose or change these settings through wyco.

### Release Requests

A release request replaces reading first and declassifying later. The user decides while the data is still inside the daemon.

1. **Request.** The agent names a capability, tier, input and purpose. The daemon validates the input and obtains any approval needed to run the call.
2. **Hold.** The daemon runs the call, projects the result to the requested tier and holds that payload. The agent receives only a request ID and a pending status.
3. **Decide.** The Trusted Shell shows the exact payload with its capability, tier, labels and stated purpose. The user releases or declines it.
4. **Collect.** The agent collects a released payload once, using the request ID. The daemon then discards it.

* The released bytes are the previewed bytes. The daemon never re-runs the call between preview and collection.
* A request covers one fixed payload. A `stream` capability must be reduced to a single emission. Continuous access belongs in an application.
* Request IDs are unguessable and single-use. Held payloads stay in memory, expire after 10 minutes, and are lost on daemon restart. Results over 256 KB cannot be previewed and fail; use a narrower tier.
* A declined or expired request reports only that status. Upstream error text may contain private values, so it goes to the Trusted Shell and the agent receives a generic failure.
* Audit records name the capability, tier, purpose and outcome. They never contain the payload.
* Approval authority belongs to the authenticated Trusted Shell. A `confirmed` value supplied by the caller carries no authority.

Release is final. Once an agent has a payload, wyco cannot recall it or govern where the harness sends it.

### Application-Level DIFC & Sandbox Controls

* **Application DIFC:** If an approved app's `wyco.json` combines any `sensitive` capability with any `external` capability, the daemon forces `confirm: "per_invocation"` on the `external` capability and highlights the combination in the approval modal. If the app also holds any `untrusted` capability, its `external` and `destructive` calls require `typed_confirm`.
* **No Declassification:** Users cannot clear an application's `sensitive` or `untrusted` labels.
* **Props Updates:** An agent may freely update `props` on a view whose app holds no privileged capability. Updating `props` on an app that holds a `sensitive`, `external`, `mutating` or `destructive` capability always requires `per_invocation` approval showing the new values, so an injected agent cannot silently steer privileged inputs.
* **Purpose:** A human-readable reason shown at approval and recorded in the audit log. It is the agent's claim, not a security boundary.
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
* **`ApprovalRequest`** (Trusted Shell only): `id`, `kind` (`agent_call | app_call | props`), `status` (`awaiting_confirmation | running | awaiting_release | released | collected | declined | failed | expired`), `required`, `target`, `disclosure_tier_id?`, `channel?`, `labels`, `actor_id`, `purpose`, `input`, `payload?`, `shell_error?`, `created_at`, `expires_at`. It carries private values, so it is held in memory and never returned to an agent or audited. Agents see only `pending`, `released`, `collected`, `declined`, `failed` or `expired`.
* **`DecisionRecord`:** `id`, `at`, `actor` (`agent | app`), `actor_id`, `purpose`, `action`, `outcome` (`granted | denied | modified`), `details`. A release is recorded as a `granted` or `denied` decision with a `release:<capability_id>` action.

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
| `packages/core` | TS + Zod | Single source of truth for schemas (`wyco.json`, `Signal`, `CapabilityDescriptor`, `ApprovalRequest`, `DecisionRecord`, wire frames) |
| `packages/sdk` | TS + Zod | `@wyco/sdk` (`createServer`, `capability`, Zod → JSON Schema, stdio MCP + wyco metadata) |
| `apps/daemon` | **TS (Node + Hono)** | Registry (`wyco.yaml` stdio), fail-closed `FieldMask`/reducer projector, agent release policy + application DIFC gate, Environment codegen, TS typecheck + `esbuild`, Deno worker supervisor, audit log |
| `apps/web-ui` | React / TS | **Trusted Shell** (boundary banner, approvals, release previews, provenance badges, `/view/json` inspector, error console, kill-switches) + strict-CSP sandboxed iframe host (`MessageChannel`) |
| `apps/mcp-server` | TS | MCP front-end for external agent harnesses |

### Build Milestones

M1 and M2 record what was built, including the agent-session exposure model that §4 replaces.

| Milestone | Scope | Verification Gate |
| --- | --- | --- |
| **M0: Workspace & Daemon Scaffold** | Restore `apps/daemon` as `@wyco/daemon` (Node + Hono) in the `pnpm` workspace; remove Go stubs. | `pnpm build && pnpm typecheck` passes across all packages. |
| **M1: Core Contracts & Wire Frames** | Implement Zod schemas and inferred types in `packages/core` (`CapabilityDescriptor`, `ApplicationManifest`, `Signal`, `StreamStatus`, `ExposureState`, `DecisionRecord`, wire frames, export naming helper). | `node --test` suite in `packages/core` validates valid/invalid fixtures, NAS Demo `wyco.json`, and wire frame round-trips. |
| **M2: Daemon Core (Registry, Projector, Gate)** | Implement `wyco.yaml` stdio MCP client/registry, fail-closed `FieldMask`/reducer projector, 2-bit `ExposureTracker` (agent + app DIFC + declassification), `output_schema` validator, rate limiter, `DecisionRecord` audit log, and Hono HTTP/SSE routes. | `node --test` suite covers array/nested projection, DIFC matrix, `ErrCannotEndorseUntrusted`, output-schema rejection, and rate limits. |
| **M3: `@wyco/sdk` & Mock NAS Server** | Build `packages/sdk` and the mock NAS server (`shares.list`, `files.read`, `metrics.watch`, `service.restart`). | Daemon boots mock NAS via `wyco.yaml`, lists capabilities, projects `shares.list` to `metadata_only`, and streams `metrics.watch` as `Signal<T>`. |
| **M4: Environment Codegen & Deno Supervisor** | Generate per-component `@wyco/*` `.d.ts` (tier-projected) + shims, typecheck (inputs + output harness), bundle with `esbuild`, spawn `--deny-all` Deno workers over `stdin`/`stdout` NDJSON IPC, validate `emit` payloads against `output_schema`, route `notify` + `watcher$`, and wire kill-switches. | NAS `watcher.ts` passes typecheck, rejects ungranted fields/capabilities, triggers alerts when temp > 75°C or share >= 90%, rejects invalid emissions, and terminates cleanly on kill. |
| **M5: Trusted Shell, Iframe Host & MCP Front-End** | Build React Trusted Shell (`apps/web-ui`), strict-CSP iframe + `MessageChannel` bridge, `esbuild` bundling for `view.tsx`, `/view/json` inspector, and `apps/mcp-server`. | **End-to-end NAS Demo:** Agent reads only NAS schemas via MCP → submits `wyco.json` → receives `.d.ts` → writes `watcher.ts` + `view.tsx` → user approves → dashboard renders live metrics, files, and `watcher$` alerts with 0 bytes to LLM → `service.restart` triggers confirmation modal. |

### Harness-First Ergonomics, Agent-Seeded Data & Cross-Agent Recall (M6)

* **Agent-Seeded Data Views (`props_schema` + `props`):** `components.view` may declare an optional JSON Schema `props_schema` so agents can separate data from code (e.g., comparison tables, calculators, trip planners) and render pure zero-capability views (`capabilities: []`) inside the same strict-CSP iframe. Updating `props` on zero-capability views is frictionless; updating `props` on apps holding `sensitive`, `external`, `mutating`, or `destructive` capabilities requires approval showing the new values (§4) so prompt injections cannot silently steer privileged inputs.
* **Persistent App Store & Cross-Agent Recall (`~/.wyco/apps/<id>/`):** Approved manifests, source files (`watcher.ts`, `view.tsx`), agent-authored `props.json`, and `audit.jsonl` persist on disk across daemon restarts. `@wyco/mcp-server` exposes `wyco.list_apps`, `wyco.get_app` (static manifest/code/generated `.d.ts`/agent `props` only—never private runtime emissions or gated logs), and `wyco.open_app` so any agent harness can recall, focus, or iterate on existing apps.
* **Auto-Exposed Read-Only Non-Sensitive Tools:** `@wyco/mcp-server` automatically surfaces governed capabilities with `effect === "none"` and neither a `sensitive` nor an `external` label directly in MCP `tools/list` (still routed through the daemon gate so results carry their labels and calls are audited), while keeping `sensitive`, `external`, `mutating`, and `destructive` capabilities behind `wyco.catalogue` → `wyco.plan_app` / explicit `wyco.invoke`.
* **Daemon Auto-Start:** When an external harness spawns `@wyco/mcp-server`, it probes the daemon's `/health` endpoint and auto-starts the local daemon if not already running.

### Consent Boundary & Agent Release Policy (M6.5)

**Status — implemented.** M6.5 makes approval something only the user can give, and replaces agent-session exposure tracking with the policy in §4. M7 stores private values behind this boundary, so it must hold first.

#### Must-do — separate the shell from everything else

* **Network exposure.** Bind the daemon to loopback only. Replace wildcard CORS with an allowlist containing the shell's own origin, plus the Vite origin in development. Reject requests with an unexpected `Host` or `Origin`.
* **Two roles.** Authenticate every route except `/health`, the static shell page and the pairing exchange. Routes not listed for the agent role need the shell role. The shell role can approve apps, confirm calls, decide releases, start and stop programs, and read runtime data such as `/view/json`, status, streams, events and the audit log. The agent role can read the catalogue, plan and recall apps, submit source and props, open approved apps, invoke capabilities under §4, and collect released payloads. `/invoke/app` belongs to the shell role, which hosts the iframe. Workers keep using their supervised IPC channel.
* **Credentials.** A browser becomes the shell by opening a one-time pairing link, valid for 5 minutes, and receives an `HttpOnly`, `SameSite=Strict` cookie for 30 days. `pnpm shell:pair` prints a new link. Agents use a separate token in `~/.wyco/agent-token`, which the MCP server reads.
* **Approve what was shown.** An approval carries a digest of the displayed manifest and props. The daemon rejects it if either changed.
* **Daemon-issued confirmations.** Remove caller-supplied `confirmed` values. A gated call creates a pending confirmation bound to the caller, capability and exact input. The shell resolves it, and it works once.
* **View egress.** Serve the shell with a `frame-src` policy so a generated view cannot send data out by navigating its own frame.

#### Must-do — replace session exposure with §4

* Implement the direct agent call policy, `wyco.yaml` access settings and release requests, including the shell's release preview. Access settings are edited in `wyco.yaml`; the shell displays them.
* Remove `ExposureTracker` session state, the `/exposure` routes, `wyco.exposure_status`, declassification and the shell's exposure panel. Keep the application DIFC rules.
* Stop listing `external` capabilities as direct MCP tools.
* Require approval for every agent props update to a privileged app, whether or not the caller identifies itself.
* Keep values out of audit records, including notification text.

#### M6.5 verification gates

| Scenario | Required result |
| --- | --- |
| Forged approval | Approving an app, confirming a call or deciding a release fails without the shell role, from a foreign origin, and with agent credentials. The daemon is unreachable from a non-loopback address. |
| Self-asserted confirmation | A `confirmed` value in a request has no effect. A resolved confirmation cannot be reused or applied to different input. |
| First sensitive read | A new agent asking for a `sensitive` capability receives only a request ID. After release it collects exactly the previewed payload, once. Declined and expired requests return no payload or upstream error text. |
| No history dependence | The same call gets the same decision under a new session ID, after a daemon restart and after earlier reads. |
| Props steering | Updating props on a privileged app always waits for approval. A zero-capability view still updates without a prompt. |
| Audit contents | Distinctive values placed in a release payload, a notification and a props update never appear in `audit.jsonl`. |
| View egress | In a real browser, a view that navigates its own frame to a non-loopback URL sends no request. |

#### Limits and exclusions

* An agent with shell access as the same OS user may still read daemon files or credentials. M6.5 does not change invariant 1, and the boundary attestation must say so plainly.
* Approval still covers the manifest only. Source submitted after approval can run without a new decision as long as it stays within the approved manifest. M7 keeps this rule and adds a record of every revision.
* Watchers cannot wait for a person, so a watcher call that needs confirmation still fails with `APPROVAL_REQUIRED`. This is intended for now: a background program cannot combine private data with an external service.

### Shell Workspace & Real Sources (M6.6)

**Status — implemented.**

* **Workspace.** Open views are tiles the user can reorder, resize or maximize. A view reports its content height, which the shell treats as untrusted and clamps. Layout is kept in the browser. Views share base styles for plain HTML elements in light and dark, so generated views look consistent.
* **wyco asks, programs tell.** One colour is reserved for wyco's own questions and appears outside view frames, where a view cannot draw. A question raised by a view appears attached to that view; every other question appears in the inbox. Notifications are plain text under the program's name, grouped per program, and never styled as a question. Desktop notifications name the sender and omit the content.
* **Disclosure.** Approval lists each grant in plain language by its most consequential effect, with the fields its tier withholds blacked out. An update shows changed access first. Previews render every field, reveal invisible characters, and offer the exact JSON.
* **Sources.** Every source is an MCP server listed in `wyco.yaml`, with its own process. There is no second authoring format. A narrower view that a FieldMask cannot express, such as an unread count, is registered as its own capability with its own labels. A source that fails to start is reported in the shell and does not stop the daemon.
* **Keys.** `wyco.yaml` lists the names of the keys a source needs under `secrets`, never their values. Values are kept in `<stateDir>/secrets.json`, readable only by the OS user and not encrypted, or taken from the daemon's environment. A source receives only the keys it lists and a short list of basic variables. The daemon replaces key values in source errors and logs. No route returns key values. Invariant 1 still applies: a process running as the same OS user can read the file.

### Versioned Manifests, Traceability & Private Persistent State (M7)

**Status — planned.** M7 extends the v1 lifecycle and M6 recall contract. An agent can build and later revise a useful application without seeing the information its user accumulates. The manifest defines the application's authority, including what it may retain. The user approves that contract, and is asked again when it changes. Private values belong to the installation and survive changes of revision, daemon restart, and change of authoring agent.

#### Must-do — version and approve the whole application

Keep the existing discover → plan → author → verify → approve workflow. Extend `diffManifestEscalation()`, `DecisionRecord`, and the frozen manifest rather than creating a second permission system. **The manifest diff decides when to ask.** An update whose manifest adds or widens a dependency (a capability, tier, limit, stream, state document or component) requires Trusted Shell approval. A source-only update, or one that only reduces access, activates without asking. It is still a new revision, recorded in the trace and shown in the shell. The remaining risk is accepted: new code can use existing access differently. Existing per-invocation confirmations still apply after installation.

| Identity | Meaning |
| --- | --- |
| Manifest `id` and `version` | Agent-facing name and release label. Neither grants access to an installation. |
| Installation ID | Stable daemon-issued identity for one user's installed application, active revision and private storage. A fresh install with the same manifest ID starts empty. |
| Revision ID | Immutable daemon-issued identity for a verified candidate, bound to its installation, parent revision, complete normalized manifest, sources and executable artifacts by digest. |
| Document revision | Daemon-managed counter for concurrent writes to one state document, independent of application versions. |

1. **Propose.** Target an installation and its current revision explicitly for updates. Keep draft manifests, generated environments, sources and bundles separate from the active revision. An approved program may continue running during review. Runtime grants, props checks and component dispatch use only the active revision.
2. **Verify and compare.** Compile and validate the complete candidate. Show the parent and proposed versions, purpose, changed components and source diff, capability grants, tiers, constraints, confirmations, rates, streams, output and props schemas, state schemas and access changes. Highlight new readers of existing data, new writers and new egress paths. Distinguish daemon-computed changes from the agent's description. Show first-install authority in full.
3. **Decide, when the diff requires it.** Bind the user's decision to the exact candidate and parent. Editing a candidate invalidates its pending approval. Reject stale approvals if another update has activated. Declining an update leaves active code, grants and values untouched. Ordinary props updates and document writes follow runtime policy without creating software revisions.
4. **Activate.** Quiesce old writers, recheck the parent, artifact digests and current state compatibility, then atomically switch the active revision and record activation. Revoke old component sessions and subscriptions. On failure, preserve the previous revision and values and resume prior service where possible. Recovery after interruption must select one complete revision. Restoring an installation does not implicitly start a stopped program.
5. **Trace.** Preserve immutable manifests, sources and artifact identities. Link approval or denial, activation outcome, component starts, capability decisions and committed state changes to installation, revision, component where applicable, timestamp and decision ID. Record document name and revision for writes. Keep values and raw diagnostics out of audit records. The shell must be able to answer which change granted access and which implementation last wrote a document.

Keep approval status separate from execution status. For legacy M6 records without proof that stored source matches an approval, retain the files and props and require review before running them with M7 authority.

#### Must-do — typed private state for views and programs

Add optional top-level `state` and per-component `allowed_state` to `ApplicationManifestSchema`. A program uses the existing `components.watcher` contract. Each named document has a JSON Schema. Access defaults to none. Reject undeclared references, unknown modes and names that cannot be mapped unambiguously to generated exports. The manifest contains schemas only. Agent-authored `props` remain recallable and separate from private values.

A view can edit a monthly budget while a background program observes it and records the latest check. This works without an MCP server.

```json
{
  "id": "budget",
  "name": "Monthly budget",
  "version": "1.0.0",
  "purpose": "Track remaining funds locally",
  "capabilities": [],
  "state": {
    "budget": {
      "schema": {
        "type": "object",
        "properties": {
          "limit": { "type": "number", "minimum": 0 },
          "spent": { "type": "number", "minimum": 0 }
        },
        "required": ["limit", "spent"],
        "additionalProperties": false
      }
    },
    "lastChecked": { "schema": { "type": "integer", "minimum": 0 } }
  },
  "components": {
    "view": {
      "entry": "view.tsx",
      "runtime": "browser_iframe",
      "allowed_state": { "budget": "read_write", "lastChecked": "read" }
    },
    "watcher": {
      "entry": "watcher.ts",
      "runtime": "deno_worker",
      "allowed_state": { "budget": "read", "lastChecked": "read_write" },
      "output_schema": { "type": "number" }
    }
  }
}
```

Generate a component-specific `@wyco/state` module using ordinary TypeScript and RxJS. For example, the program can derive its output with `budget.changes$.pipe(map(b => (b?.limit ?? 0) - (b?.spent ?? 0)))`. Only the view gets a writable budget. The following API illustrates the required semantics. Exact names remain open.

```ts
interface ReadableState<T> {
  readonly changes$: Observable<T | undefined>;
  get(): Promise<{ value: T | undefined; revision: number }>;
}

interface WritableState<T> extends ReadableState<T> {
  set(value: T, expectedRevision: number): Promise<number>;
}
```

* **Read and observe.** A subscription emits the current committed value, then subsequent commits in order without a gap. An absent value is `undefined` in TypeScript, distinct from JSON `null`. Use an explicit absence marker on the wire. Unsubscribe on unmount, stop or revocation.
* **Commit.** The daemon checks the active component grant, schema, size limits and expected revision on every write. Commit the value, incremented revision, provenance and trace metadata together before publishing. Reject stale writes with a conflict so the caller can reread. Never silently overwrite a concurrent edit. A write grant permits replacement of the whole document. Explain this scope at approval.
* **Evolve.** Preserve compatible values across updates. Reject activation if retained values fail a proposed schema, including when a removed document is declared again. Removing a declaration revokes access and retains the data. Permanent deletion of retained storage requires a separate explicit user decision in the shell. M7 can ship without automatic migrations.

#### Must-do — enforce the privacy boundary across revisions

* **Bind callers at the daemon.** Build on the shell and agent roles from M6.5. Bind iframe and worker requests to host-issued installation, revision and component sessions. Caller-supplied IDs or confirmation flags alone carry no authority. Restrict browser origins and apply the same checks to subscriptions, reads, writes and capability calls.
* **Separate storage and recall.** Use a daemon-owned private store outside the recallable application record. Agents may retrieve declarations, generated types, implementation and agent-authored props. Exclude private values, value-derived previews, runtime emissions and raw validation errors from MCP, list/open responses, agent events and diagnostics. Keep state activity out of agent-visible app timestamps. The v1 ambient-access limitation still applies.
* **Preserve information flow.** Treat state access as privileged even with zero capabilities. Treat an app with private state as privileged for props updates (§4). Treat every private document as sensitive. Persist conservative source labels from possible component inputs, including upstream streams and other documents, with writes. Preserve prior untrusted provenance across edits, restarts and upgrades. Include state sources in daemon-minted signals and application DIFC checks. If provenance is incomplete, assume sensitive and untrusted. Removing the original capability must never make retained information safe to send externally.

#### M7 verification gates

| Scenario | Required result |
| --- | --- |
| Cross-agent journal | Create a zero-capability journal, enter a distinctive private value, restart, then have another agent add a calendar view. The shell displays the original entry. No agent-visible response, diagnostic or audit payload contains it. |
| Revision isolation | An update that widens access cannot change running behavior before approval. A source-only update activates as a complete, recorded revision without asking. Decline, stale approval, failed compilation and interrupted activation leave a coherent installation. Trace a successful write back to the revision that made it. |
| Access and concurrency | Exercise view-only, program-only and shared documents. Deny forged callers, old sessions, cross-installation reads and read-only writes at runtime. Two writers using the same revision produce one commit and one conflict. |
| Retention and DIFC | Remove a data source, restart and add an external sink. Retained sensitive and untrusted data still triggers typed confirmation. An incompatible schema cannot destroy the original values. |

#### Nice-to-have — follow after the required gates

* Shell history with side-by-side source comparison, private storage inspection, export and user-controlled backups.
* Isolated, capability-free migrations authored against old and new schemas. Preview the change locally, bind migration code to approval, validate results transactionally and report only sanitized failures to the agent.
* Restore a prior implementation, asking if its manifest needs more access, after checking state compatibility. Keep historical code recall separate from private snapshots.
* Extend the NAS demo with editable thresholds, persisted alert acknowledgements and notification deduplication across restarts.

#### Undecided — keep out of the initial contract

* Storage engine, physical layout, encryption at rest and key recovery, quota defaults, and retention periods for orphaned documents and historical artifacts.
* Release-label ordering, exact generated state API, fine-grained collection updates and multi-document transactions.
* Renaming `watcher` to `program`, multiple named programs, scheduling and automatic restart policy. M7 retains the existing component names and cardinality.
* Composing applications from one another. This follows M7.
* Whether applications should ever share state directly or expose selected outputs through governed capabilities. M7 isolates installations.

---

## 8. Deferred Open Questions (Post-v1)

1. **[OPEN]** `fire` idempotency / dedup tokens for destructive retries.
2. **[OPEN]** Federated annotation trust / cryptographic vouching (v1 defaults unattested brownfield servers to `untrusted` + `external`).
3. **[OPEN]** Local Unix-socket `~/.wyco/daemon.sock` auto-join for externally launched host apps (v1 uses uniform `wyco.yaml` stdio spawning).
4. **[OPEN]** Networked capability registry vs. local-only federation (v1 is local-only).
5. **[OPEN]** Parameterized/callable program components (`input_schema` → `export default (input) => Observable<Output>`).
6. **[OPEN]** Porting `apps/daemon` to a standalone Go binary if idle memory footprint or zero-runtime distribution becomes a priority.
