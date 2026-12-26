# wyco — v1 Design Specification

> **Status:** Locked v1 baseline with the agent release policy in §4 (M6.5) and planned milestones M7–M10 in §7. Items marked **[OPEN]** are explicitly deferred beyond v1.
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
  * `request` — 1 response, then complete (`async (ctx, arg) => T`).
  * `stream` — 0..N emissions until complete/cancel (`async function* (ctx, arg) { yield T }`).
  * `fire` — an action with no output (`async (ctx, arg) => void`). On the wire it is one `null` once done, or an error.
  * An **action** is a `fire`, or a `request` whose effect isn't `none`. It runs once per call and to its end, even if the caller leaves: cut off halfway, nobody would know what it had done. Everything else is cancelled when the last subscriber leaves.
* **Labels (DIFC):** `sensitive` (confidentiality) | `untrusted` (integrity) | `external` (egress sink).
* **Effect:** `none` | `mutating` | `destructive`.
* **Disclosure Tiers (Output Narrowing):** Enforced as **projection at the source** by the daemon. v1 uses fail-closed `FieldMask` (`fields: string[]`) + built-in reducers (`exists`, `count`, `full`). Defaults to `{ full: { reduce: "full" } }`.
  * **`FieldMask` Grammar:** Supports dot-paths (`disk.tempC`), nested array paths (`items[].name`), and implicit element-wise projection when the top-level output is an array (e.g., `shares.list` with `fields: ["name", "usedPct"]`). Unknown/missing paths are omitted (fail-closed; never falls back to full output).
* **Input Constraints & Metadata Preservation (Input Narrowing):**
  * `@wyco/sdk` preserves all Zod `.describe(...)` text and validation bounds (`.min`, `.max`, `.regex`, `.default`, `enum`, etc.) into JSON Schema `input_schema` and `output_schema`.
  * Users may further narrow capability inputs via optional `input_constraints` (JSON Schema overlay) in `wyco.yaml` overrides or `wyco.json` capability grants (e.g., capping `targetTempC` at `maximum: 80` or restricting `filesRead.path` via `pattern`).
  * Environment codegen emits descriptions and non-type JSON Schema constraints as **standard JSDoc** (`@minimum`, `@maximum`, `@pattern`, `@default`, etc.) directly into generated `@wyco/*` `.d.ts` files so agents see them during authoring.
  * The daemon gate validates every incoming `invoke` payload at runtime before prompting or forwarding to the MCP server: against `input_schema`, the limits in `wyco.yaml` and those in the grant, each by itself. An application can add limits but never loosen the user's.

### Caller & Channel Semantics

| Caller | Governing Policy | Channel Semantics |
| --- | --- | --- |
| **Agent (direct MCP call)** | Direct agent call policy (§4) | `channel: "agent"` (returns projected data to LLM; `sensitive` results only through an approved release request) **or** `channel: "view_only"` (sends the result directly to Trusted Shell's built-in `/view/json` inspector; `effect: "none"` only; 0 bytes to LLM). |
| **Application (`view.tsx` / `watcher.ts`)** | Frozen `wyco.json` manifest | Always local (0 bytes to LLM). No `channel` field in `wyco.json`. Watchers emit structured `Signal<O>` streams (validated against `output_schema`) and local notifications via `notify()`. |

### Authoring DX (`@wyco/sdk`)

Server authors write *one* handler returning plain data (never `Signal<T>`) using Zod schemas. `request`, `stream` and `fire` each fix what the handler may return, so a handler of the wrong kind does not compile. The daemon turns every shape into `Observable<Signal<T>>` at the gate boundary, in one place (`WycoGate.run`).

```ts
import { createServer, request, stream } from "@wyco/sdk";
import { z } from "zod";

const nas = createServer("nas", { description: "Home NAS control" });

nas.register(
  request("shares.list", {
    description: "List NAS shares and capacity",
    labels: ["sensitive"],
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
  stream("metrics.watch", {
    description: "Stream live NAS CPU and disk metrics",
    labels: ["sensitive"],
    input: z.object({ intervalMs: z.number().default(5000) }),
    output: z.object({ cpuPct: z.number(), tempC: z.number() }),
    handler: async function* ({ signal }, { intervalMs }) {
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
3. **Auto-Mapped MCP Metadata + Just-in-Time Enrichment:** Wrapped brownfield servers automatically map standard MCP `ToolAnnotations` (`readOnlyHint` → `effect: "none"`, `destructiveHint` → `effect: "destructive"`, `openWorldHint` → `labels: ["untrusted", "external"]`) and MCP `outputSchema` when present, defaulting unannotated tools fail-closed to `["untrusted", "external"]` + `mutating`. Users can refine tiers, labels, or `input_constraints` directly from Trusted Shell approval modals (persisted back to `wyco.yaml`). Local `$ref`s in their schemas are inlined on arrival, so types, disclosure and sample data see the real shape. A tool that replies with `isError` fails the call; its text never reaches a view as data.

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

* **`defaults`** apply to every tool of a source. They replace what wyco would guess, but never lower what the source declares about itself: labels are added, and the stricter effect counts.
* **`overrides`** name one tool, and are the last word on it.
* **`tier_order`** lists the narrowest tier first. Tiers added without one go before the first wider tier.

---

## 3. Two-Layer Reactive Architecture (`Signal<T>` vs. Vanilla RxJS/React)

To keep generated code reliable across **27–35B local models and frontier models**, wyco strictly separates the **system envelope (`Signal<T>`)** from the **model-authored code surface (vanilla RxJS + React)**:

### Layer A: System, Wire & Trusted Shell Surface (`Observable<Signal<T>>`)

* Every capability invocation (`request`, `stream`, `fire`) and every running watcher component is normalized by the daemon and worker host into `Observable<Signal<T>>` on the wire.
* `Signal<T>` carries per-emission metadata (`value`, `sources[]`, `timestamp`), while stream lifecycle transitions (`pending`, `awaiting_approval`, `live`, `stale`, `rate_limited`, `completed`, `errored`) travel as wire control frames.
* The **Trusted Shell** consumes `Signal<T>` + lifecycle frames directly to display provenance/taint badges, approval prompts, `/view/json`, and kill-switches.
* Because `Signal<T>` is minted and verified strictly at the daemon/host boundary, untrusted JS inside generated components cannot forge provenance or strip labels.

### Layer B: Model-Authored Code Surface (Vanilla RxJS + Vanilla React)

Generated `@wyco/*` shims unwrap `Signal<T>` → plain `T` so models only write standard TypeScript, `'rxjs'`, and `'react'` with a minimal import vocabulary:

* **Imports:** `'rxjs'`, `'react'`, `'@wyco/<server>'`, `'@wyco/app'` (sibling watcher streams), and `'@wyco/core'` (`notify`). No custom RxJS operators or custom React hooks.
* **Deterministic export naming:** Strip the `<server>.` prefix and `camelCase` dotted/snake/kebab segments (`shares.list` → `sharesList`, `metrics.watch` → `metricsWatch`, `files.read` → `filesRead`, `service.restart` → `serviceRestart`).
* **Invokable Capabilities vs. Subscribable Component Streams:**
  * `@wyco/<server>` exports **invokable functions** (`export function`): reads and streams return `Observable<T>`. Actions return a promise, because a second subscriber to an observable would repeat them: `Promise<T>` for a `request` with an effect, `Promise<void>` for `fire`. Output types are **already projected to the granted disclosure tier**, and descriptions + JSON Schema bounds (`@minimum`, `@maximum`, `@pattern`, `@default`) are emitted as JSDoc on functions and properties.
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
* **Modification Escalation (v1 baseline, refined by M7 in §7):** Any edit adding a capability, widening a disclosure tier, expanding a component's `allowed_capabilities`, raising rate limits, changing `output_schema`, or touching `mutating`/`destructive` calls requires re-approval. A tier is wider if it can show anything the old one did not. That is worked out from what the two show, not from `tier_order`.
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
* **No Declassification:** Users cannot clear an application's `sensitive` or `untrusted` labels. From M8, a user decides whether what they enter themselves is private. That choice never clears a label inherited from a source.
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
* **`Signal<T>`:** `value`, `sources: SignalSource[]`, `timestamp`.
* **`StreamStatus`:** `idle | pending | awaiting_approval | live | stale | rate_limited | completed | errored`.
* **`ApprovalRequest`** (Trusted Shell only): `id`, `kind` (`agent_call | app_call | props`), `status` (`awaiting_confirmation | running | awaiting_release | released | collected | declined | failed | expired`), `required`, `target`, `disclosure_tier_id?`, `channel?`, `labels`, `actor_id`, `purpose`, `input`, `payload?`, `shell_error?`, `created_at`, `expires_at`. It carries private values, so it is held in memory and never returned to an agent or audited. Agents see only `pending`, `released`, `collected`, `declined`, `failed` or `expired`.
* **`DecisionRecord`:** `id`, `at`, `actor` (`agent | app`), `actor_id`, `purpose`, `action`, `outcome` (`granted | denied`), `details`. A release is recorded as a `granted` or `denied` decision with a `release:<capability_id>` action.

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
| `packages/sdk` | TS + Zod | `@wyco/sdk` (`createServer`, `request`, `stream`, `fire`, Zod → JSON Schema, stdio MCP + wyco metadata) |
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

**Status — implemented.** M6.5 makes approval something only the user can give, and replaces agent-session exposure tracking with the policy in §4. M8 stores private values behind this boundary, so it must hold first.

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

### What Comes Next (M7–M10)

The original M7 grew to cover several projects. It is now split so that each milestone can ship, and be used, on its own.

| Milestone | What the user gains | Needs |
| --- | --- | --- |
| **M6.7: View Toolkit** (done) | Better-looking views, and agents that can tell when a view is broken | Nothing new |
| **M7: Application Revisions & Trace** | Safe updates, with a record of what changed and who allowed it | M6.5 |
| **M7.5: Groundwork** | Approvals that still hold when a source changes, and a simpler manifest | M7 |
| **M8: Private State** | Apps that remember what the user enters, without agents seeing it | M7.5 |
| **M8.5: Combined Applications** | Larger apps made of smaller ones that share information | M8 |
| **M9: Saved Copies** | One approved template used for many sets of data | M8 |
| **M10: Send to Agent** | A way to hand an app's data back to an agent, on purpose | M8 |

M8.5, M9 and M10 do not depend on each other. Parts that belong together are combined into one application (M8.5). Connecting separate applications stays an open question (M8).

Three decisions belong to an earlier milestone than the feature they serve, because changing them later would mean migrating stored records or private data:

* M7 identifies every component by name, although an application has at most one view and one program. In a combined application the names are longer, such as `nas/view` (M8.5).
* M8 stores every document under an installation **and a copy**, although only one copy exists until M9.
* M8 records for each document, from the first write, which sources its data may have come from. This cannot be reconstructed afterwards.

### View Toolkit (M6.7)

**Status — implemented.** Before M6.7, views could import only React and RxJS, and an agent learned whether its code compiled but not whether it worked.

* **Charts.** Views may import `recharts`. It is bundled only when it is used, since the frame loads nothing from the network. Series colours are the shared variables `--series-1` to `--series-6`, checked for contrast and colour blindness in light and dark.
* **Render check.** After a view compiles, the daemon opens it in a headless browser under the same document, sandbox and CSP as the shell. It returns the visible text, the number of lines and shapes drawn, what the view called, and problems: errors, a blank view, a chart without data, text that is hard to read in light or dark, sideways scrolling, an attempt to open another page, and props that are ignored when they arrive late.
    * Every capability, stream and prop value is made up from its schema at the granted tier, or supplied by the agent as `sample_data`. The check never calls a source and never reads runtime data or saved props, so its report holds nothing private.
    * The report is mostly advice, because made-up data can look wrong where real data would not. Since M7, one result refuses a submission: a view that shows nothing, stops responding or leaves its page is `broken`. An agent whose view only shows something for particular values supplies them as `sample_data`. Before calling a view broken for being blank or not responding, the check opens a plain view: if the computer is too busy to show even that, the result is `not_checked`, and the submission goes ahead.
    * wyco uses an installed Chrome or Chromium and never downloads one. Without one, the report says `not_checked`, never a pass.
* **Tailwind.** The classes a view uses are compiled into its bundle. The theme contains only the shared CSS variables, such as `bg-surface` and `text-muted`, and no default palette, so every view follows light, dark and later user styling (§8). A class name that produces no style is reported as a warning.
* **One source for the rules.** The base styles, the sandbox document and the guide agents receive are all in `@wyco/core/view`.

#### M6.7 measurements

Three views, each written four times with no library, with each one, and with both, by a local model (`qwen4-35b-a3b`, 3-bit). Every view went through the daemon's compiler and render check. "Tokens" is the median first attempt for the view that asks for one chart, where the difference is largest. Run it again with `pnpm --filter @wyco/evals eval:views`.

| Libraries | Works first time | After one correction | Tokens, chart view | Bundle | Compile |
| --- | --- | --- | --- | --- | --- |
| None | 11 of 12 | 12 of 12 | 7,292 | 478 KB | 385 ms |
| Recharts | 10 of 12 | 11 of 12 | 1,685 | 1,211 KB | 503 ms |
| Tailwind | 11 of 12 | 12 of 12 | 8,969 | 481 KB | 388 ms |
| Both | 11 of 12 | 11 of 12 | 1,236 | 1,212 KB | 494 ms |

* **Success rates do not separate the setups.** Nearly every view works in all four, and 12 trials each cannot show a small difference.
* **Recharts is worth keeping.** A view that is mostly a chart takes less than a third of the tokens, for about 730 KB more in the views that use it. A view that mixes charts with other content saves much less.
* **Tailwind changes how views are written, not how well.** Inline styles fell from a median of 12 per view to almost none, but there was no consistent saving in tokens. It stays because it costs about 3 KB and no compile time, and keeps styling on the shared colours. Appearance was not measured.
* **The guide matters.** In a first run the model was told that Tailwind was available and never used it. The last two rows are from a second run, after the guide said to use it instead of inline styles.
* A larger model may behave differently.

#### M6.7 verification gates

| Scenario | Required result |
| --- | --- |
| Broken view | A view that compiles but throws, or stays blank, is reported to the agent with the reason. |
| Late data | The check also delivers props after the first render, and shows whether the view picked them up. |
| No real data | With a source returning distinctive values, a render check makes no call to it and none of its values appear in the report. |
| Theme | A chart and a Tailwind view are readable in light and dark, and change when a shared variable changes. |

### Application Revisions & Trace (M7)

**Status — implemented,** except the follow-ups below. An agent can revise a working application without disturbing it, and the user can see what changed. M7 stores no private values. Revisions are stored, only the active one runs, and an update waits when it widens access. A view that is broken in the render check is refused. The user can decline an update, and the shell lists the latest updates of each app: what changed, who allowed it, and whether the view could be tested. Running programs and open views follow the active revision, and calls from a replaced one are refused. The trace links every record about an application to its revision, and the shell shows which update granted each kind of access. Restoring a revision and comparing source are follow-ups.

Keep the existing discover → plan → author → verify → approve workflow. Extend `diffManifestEscalation()`, `DecisionRecord`, and the frozen manifest rather than creating a second permission system.

**The manifest diff decides when to ask.** An update whose manifest adds or widens a dependency (a capability, tier, limit, stream or component) requires Trusted Shell approval. A source-only update, or one that only reduces access, activates without asking. It is still a new revision, recorded in the trace and shown in the shell. The remaining risk is accepted: new code can use existing access differently. Existing per-invocation confirmations still apply after installation.

| Identity | Meaning |
| --- | --- |
| Manifest `id` and `version` | Agent-facing name and release label. Neither grants access to an installation. |
| Installation ID | Stable daemon-issued identity for one user's installed application and its active revision. |
| Revision ID | Immutable daemon-issued identity for a verified candidate, bound to its installation, parent revision, complete normalized manifest, sources and executable artifacts by digest. |

1. **Propose.** Target an installation and its current revision explicitly for updates. Keep draft manifests, generated environments, sources and bundles separate from the active revision. An approved program may continue running during review. Runtime grants, props checks and component dispatch use only the active revision.
2. **Verify and compare.** Compile and validate the complete candidate. Show the parent and proposed versions, purpose, changed components and source diff, capability grants, tiers, constraints, confirmations, rates, streams, and output and props schemas. Highlight new egress paths. Source comparison is a follow-up, because a decision covers access and not code. Distinguish daemon-computed changes from the agent's description. Show first-install authority in full.
3. **Decide, when the diff requires it.** Bind the user's decision to the exact candidate and parent. Editing a candidate invalidates its pending approval. Reject stale approvals if another update has activated. Declining an update leaves active code and grants untouched, and returns the draft to the active revision, so that a later small fix does not ask for the declined access again. A newer draft is kept. Agents can see that the last update was declined. Ordinary props updates follow runtime policy without creating revisions.
4. **Activate.** Stop old components, recheck the parent and artifact digests, then atomically switch the active revision and record activation. Revoke old component sessions and subscriptions. On failure, preserve the previous revision and resume prior service where possible. Recovery after interruption must select one complete revision. Restoring an installation does not implicitly start a stopped program.
5. **Trace.** Preserve immutable manifests, sources and artifact identities. Link approval or denial, activation outcome, component starts and capability decisions to installation, revision, component where applicable, timestamp and decision ID. Keep values and raw diagnostics out of audit records. The shell must be able to answer which change granted access.
    * The update that granted an access is the last one that widened it, by the same rules that decide when to ask. It is worked out from the saved revisions, not from the log, for the application as a whole and for each component. If an older revision is damaged, or the source is not connected, the shell says nothing instead of guessing.
    * A call is recorded once it is allowed and before it runs, because a call that fails may still have had effects. Refusals are recorded with a reason, never with the input. A call from an ended session is refused but not recorded, because the daemon no longer knows whose it was.
    * Records of agents' own calls have no revision. Records from before M7 have none either.

* **Bind callers at the daemon.** Build on the shell and agent roles from M6.5. Bind iframe and worker requests to host-issued installation, revision and component sessions. Caller-supplied IDs or confirmation flags alone carry no authority. Restrict browser origins and apply the same checks to subscriptions and capability calls.
* **Sessions.** The daemon issues a session for each open view and each running program. A call names only its session, and the daemon looks up the application, component and revision.
    * The shell gets a session only for the exact view it loaded, and only while that is the one in use. A program gets its session when it starts. The view's own code never sees its session.
    * A session ends when an update changes the component's code or access, or when the view closes or the program stops. An update that leaves the component as it was does not interrupt it: the session goes on in the new revision.
    * Ending a session stops its streams, withdraws what it was asking the user, and cancels anything the user allowed that it had not done yet. A call that already started is not interrupted.
    * What the user confirms counts for the session that asked, not for other copies of the view.
    * Sessions are kept in memory. After a restart, a view that is still the one in use gets a new one.
* **Slots.** Each installed application has a slot. Its revisions never change; the slot is what changes, as a stream that gives the current value and then every change: `active$`, `waiting$` and `component$(name)`. Programs and the shell keep up with updates by following it.
    * Saving an update changes `waiting$`. Only the gate changes `active$`, once the update is allowed and recorded on disk. A later source of updates, such as a shared library, may only propose them.
    * `component$` stays quiet when neither the code nor the access of that component changed, so nothing restarts without a reason.
    * A slot spreads a change. It does not grant access: the daemon checks every call against the active revision.
    * An open view reloads when it changes, unless the user is in it or has entered something. Then the shell offers to reload it.
    * Slots are internal. Generated code and agents do not see them, and they carry no user data, unlike `Signal<T>`.
* **Existing apps.** Import each approved app as the first revision of a new installation, without asking again: its approval already covers the manifest and not the source. An app that was never approved stays a candidate.
* **One list of components.** `components` becomes a map from a name to a component, and `runtime` says whether it is a view (`browser_iframe`) or a program (`deno_worker`). Revisions, sessions, sources and the trace use the name. Existing manifests are already valid: their entries are named `view` and `watcher`. An application holds at most one of each. One that needs more contains other applications (M8.5).
* Keep approval status separate from execution status.

#### M7 verification gates

| Scenario | Required result |
| --- | --- |
| Update that widens access | It cannot change running behavior before approval. |
| Source-only update | It activates as a complete, recorded revision without asking. |
| Failure and interruption | Decline, stale approval, failed compilation, a broken view and interrupted activation each leave the previous revision working. |
| Old and forged sessions | A component from a replaced revision, or one naming another installation, is refused. |
| Existing apps | After the upgrade, approved apps open with the same props and no new approval. |

#### M7 follow-ups and open questions

* Shell history with side-by-side source comparison.
* Before and after previews. Open the active and proposed views side by side on the same made-up data, reusing the M6.7 render check, so the user can see an update as well as read its changes. Label the data as made up. The previews make no real calls.
* Restore a prior revision, asking only if its manifest needs more access than the active one.
* **[OPEN]** Release-label ordering and retention periods for historical artifacts and the audit log. The log only grows. The daemon keeps the latest 5000 records in memory.
* **[OPEN]** Scheduling and automatic restart policy for programs.

### Groundwork (M7.5)

**Status — started.** The four faults F1 to F4 are fixed, and the daemon's files are sorted. M8 stores private data according to what an approval said. First, an approval has to mean the same thing the day after, and the manifest should say each thing once. There is nothing new to see here, except an app that pauses when one of its sources changes. The evidence for each item is in [current-state.md](current-state.md), by the number given.

Work in this order. Each step can be committed on its own.

#### 1. Keep the promises made today

F1 to F4 are fixed:

| Fault | What was wrong | Fix |
| --- | --- | --- |
| F1 | An app's own input limits could replace the user's `pattern`, `enum` or `const`. | Check the input against each set of limits in turn. Use the merged one only for the types agents see. |
| F2 | `defaults.labels` in `wyco.yaml` did nothing for real sources, and `defaults.effect` could hide a `destructive` tool. | The user's defaults replace wyco's guess, and never lower what a source declares about itself. |
| F3 | A wider tier could go live without asking, because it depended on the order in which the tiers were written. | Compare what the two tiers show, and ask unless the old one showed all of it. No order has to be trusted. |
| F4 | Two application IDs could share a folder, so planning one could hide the other. | A new ID uses only characters that are safe in a file name, and is refused if it leads to another application's folder. |

Still to do: the three smaller faults listed there, a lost capability reported as an internal error, a program's lost last value, and a network failure shown as an update. Also let the history say who decided (T11): today an approval is recorded as the app's own act. Step 4 relies on it.

#### 2. Sort the daemon's files

**Done.** The files of `apps/daemon/src` are in six folders: `http`, `gate`, `apps`, `sources`, `build` and `preview`. `index.ts` only starts the daemon; its routes are in `http`, and accepting a submission is in `apps/submissions.ts`. What nothing used is removed, except status frames (§10 there). Splitting `gate.ts` comes later, along the lines in T9.

#### 3. One list of access

The application holds the grant, and each grant names the components that use it. This replaces `allowed_capabilities`, which repeated the list for each component.

```json
{
  "id": "nas",
  "capabilities": [
    { "id": "nas.shares.list", "tier": "metadata_only", "used_by": ["view", "watcher"] },
    { "id": "nas.fan.setTargetTemp", "tier": "full", "used_by": ["view"] }
  ],
  "components": { "view": {}, "watcher": {} }
}
```

* **Why not one grant for all.** `nas.fan.setTargetTemp` runs without asking when the user presses a button. The program that watches the NAS must not get it as a side effect.
* **Why not a grant for each component.** The user approves an application, not its parts, and would read `nas.shares.list` twice.
* **`used_by` cannot be empty,** so an application cannot ask for something that nothing uses. Naming a component that does not exist is an error.
* **Widening.** Adding a component to `used_by` asks the user, as widening `allowed_capabilities` does today.
* **`entry` and `runtime` are implied** by the names `view` and `watcher`, and may be left out.
* **Existing manifests** are read as before and turned into the new form when they are next revised. A grant that nothing uses is dropped. Neither widens access, so neither asks.

#### 4. A source that changes

Today an approval stores names, and the source decides later what they mean. A tool that becomes `destructive` keeps running unasked, and a tier can come to cover more (T1). The history changes with it: past updates are compared by what the names mean now, so the same record can credit a different update after a source changes.

* **Save the meaning.** Each revision keeps what its capabilities meant when it was approved: shape, labels, effect, the tiers in use, and schemas.
* **Compare at start.** When a source connects, the daemon compares what it says with what the active revisions of the apps that use it saved. A source that is offline has not changed. Revisions from before this step take what their sources say at the first start after the upgrade, since nothing older is known.
* **What counts.** Any change to the labels, effect, shape or tiers that an app uses. A changed schema counts only if the app no longer builds against it.
* **Pause.** The app's program stops and its view does not open. In its place the shell shows which capability changed, from what to what, and three ways on:
    * *Accept it as it is,* if the code still builds. The user approves the new meaning.
    * *Have it revised.* An agent submits a new revision for the new meaning.
    * *Undo the change in the source.* wyco cannot do that. If the source goes back to what was approved, the app resumes without asking.
* **A new chain.** The first two start a new chain of revisions with a full approval, because the old ones were allowed under another meaning. It begins with a reference to the revision it came from. The installation stays the same, so saved data (M8) and its record of sources survive.
* **Agents** are told that the app is paused and which capability changed. Capability descriptions are theirs to read already.

#### M7.5 verification gates

| Scenario | Required result |
| --- | --- |
| The user's limits | With `pattern: ^/media/` in `wyco.yaml`, no manifest gets another path through. |
| Background program | A program cannot call a capability that only the view uses, by declaration or by a forged request. |
| Existing apps | An approved app with `allowed_capabilities` opens, and revises to the new form, without asking. |
| Worse meaning | A capability becomes `destructive`, or a tier gains a field. Every app that uses it is paused before its next call. Others are not. |
| Change undone | The source returns to its old meaning. The app resumes without a new approval. |
| Accepted | After accepting, the history shows a new chain, the revision it came from, and who allowed what. The answer for the old chain does not change. |
| Offline source | Restarting without the source pauses nothing. |

### Private State (M8)

**Status — planned.** An application can remember what its user enters. An agent can build and later revise it without seeing that information. The manifest defines what the application may retain. Private values belong to the installation and survive changes of revision, daemon restart, and change of authoring agent.

#### Must-do — typed documents for views and programs

Add optional top-level `state` to `ApplicationManifestSchema`. Each named document has a JSON Schema, and `used_by` says which components may `read` or `read_write` it, as it does for capabilities (M7.5). Access defaults to none. Reject undeclared references, unknown modes and names that cannot be mapped unambiguously to generated exports. The manifest declares documents but never holds their values.

All of an application's data is held in documents. The only difference is who writes them:

| `writer` | Written by | Agents can read it |
| --- | --- | --- |
| `app` (default) | The app's views and programs, for the user | No, except through a release the user approves (M10) |
| `agent` | The agent. Views and programs can only read it | Yes |

**An app can never write a document that agents can read.** The daemon rejects a manifest that grants it, and refuses the write at runtime. Otherwise a view could hand private data to an agent.

A document is saved by default. With `"keep": "memory"` only its latest value is held, until the daemon stops, for values that change quickly.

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
      },
      "used_by": { "view": "read_write", "watcher": "read" }
    },
    "lastChecked": {
      "schema": { "type": "integer", "minimum": 0 },
      "used_by": { "view": "read", "watcher": "read_write" }
    }
  },
  "components": { "view": {}, "watcher": {} }
}
```

Generate a component-specific `@wyco/state` module using ordinary TypeScript and RxJS. For example, a view can derive what is left with `budget.changes$.pipe(map(b => (b?.limit ?? 0) - (b?.spent ?? 0)))`. Only the view gets a writable budget. The following API illustrates the required semantics. Exact names remain open.

```ts
interface ReadableState<T> {
  readonly changes$: Observable<T | undefined>;
  get(): Promise<T | undefined>;
}

interface WritableState<T> extends ReadableState<T> {
  /** Replaces the value. Fails if someone else changed it since this component last saw it. */
  set(value: T): Promise<void>;
  /** Changes the latest value. Runs again if someone else was faster. */
  update(change: (current: T | undefined) => T): Promise<void>;
}
```

The daemon still checks a revision number on every write, but generated code does not handle it: the runtime remembers the last one the component saw and sends it along. It also sends a component's writes one after another, so that moving a slider does not conflict with itself. `update` is for values that several components write, or that grow, such as a list of alerts. Without it, every such write would need its own loop.

* **Props are an agent document.** `props_schema` stays as the short form: it declares one document with `writer: "agent"`, which the view receives as its React props. Agent updates follow the props rule in §4. The view follows changes like any other document, so data that arrives late needs no special handling.
* **Programs write documents.** A program gives views its results through state, so new programs need no `output_schema` and new views no `allowed_streams`. Both keep working in existing apps, including the replay of recent output. A program that needs a history, such as a list of alerts, saves a list.
* **Address.** Store each document under its installation, copy and name. Issue one default copy per installation and bind component sessions to it. Nothing in the generated API mentions copies. A fresh install with the same manifest ID starts empty.
* **Read and observe.** A subscription emits the current committed value, then subsequent commits in order without a gap. An absent value is `undefined` in TypeScript, distinct from JSON `null`. Use an explicit absence marker on the wire. Unsubscribe on unmount, stop or revocation.
* **Commit.** Each document has its own revision counter, managed by the daemon and independent of application revisions; a write never creates an application revision. The daemon checks the active component grant, schema, size limits and expected revision on every write. Commit the value, incremented revision, provenance and trace metadata together before publishing. Reject stale writes with a conflict so the caller can reread. Never silently overwrite a concurrent edit. A write grant permits replacement of the whole document. Explain this scope at approval.
* **Evolve.** Preserve compatible values across updates. Reject activation if retained values fail a proposed schema, including when a removed document is declared again. Removing a declaration revokes access and retains the data. M8 can ship without automatic migrations.
* **A changed schema always asks.** An update that changes the schema of a document written by the app needs a decision, even if it widens nothing. Otherwise an agent could learn a saved value by guessing: submit a schema that only one value fits, and see whether the update goes live. The agent is told that the update waits, whatever the data. Only the shell shows whether the saved values fit, and an update that cannot be activated for that reason looks to the agent like one that was not allowed.
* **Extend M7.** Declaring a document, or widening a component's access to one, counts as widening the manifest and asks the user. Comparison shows state schemas and highlights new readers of existing data and new writers. Activation waits for old writers to finish and checks compatibility with current values. The trace records the document name and revision of each write, so the shell can answer which implementation last wrote a document. Declining an update or failing to activate it leaves values untouched. Restoring a prior revision checks compatibility with current values and never brings back old ones.

#### Must-do — enforce the privacy boundary

These ship with the first stored value. None can be added later.

* **Separate storage and recall.** Use a daemon-owned private store outside the recallable application record. Agents may retrieve declarations, generated types, implementation and agent-written documents. Exclude private values, value-derived previews, runtime emissions and raw validation errors from MCP, list/open responses, agent events and diagnostics. Keep state activity out of agent-visible app timestamps. The v1 ambient-access limitation still applies.
* **Check every access.** Apply M7's component sessions to state reads, writes and subscriptions.
* **Let the user see and delete it.** The shell shows what each app has saved, and can delete one document or everything an app holds, including documents that no revision declares any more. Deleting takes a separate decision, names what goes, and cannot be undone. Agents are not told.
* **Preserve information flow.** Privacy applies to the application as a whole, like the rules in §4: any private data makes every external call ask. In a combined application it applies to the parts that share state (M8.5). Treat state access as privileged even with zero capabilities, and an app with saved state as privileged for props updates (§4). Keep a record with each document of every source that the components writing it could read, with their labels. An app's rules use the records of all its documents together. They are kept apart from the first write because M8.5 needs them for each document, and one record could not be split later. Keep them across edits, restarts and upgrades, and include it in daemon-minted signals and application DIFC checks. If a record is incomplete, assume sensitive and untrusted. Removing the original capability must never make retained information safe to send externally.

#### Must-do — let the user label what they enter

Without this, an app that keeps a watchlist and calls Finnhub would ask before every quote, because the watchlist counts as private (§4). The user knows whether a list of tickers is private. wyco does not.

For each app that writes state and makes external calls, the shell offers one choice about what the user enters: **Private**, the default, or **Not private**: this app may send it to online services without asking. The user can choose at approval and change it later in the app's settings.

It is one choice for each app because one private document is enough to make every external call ask. A choice for each document would have no effect until all of them agreed.

* **It covers what the user enters.** If the app can read a sensitive source, such as mail, or its saved data may have come from one, it keeps asking whatever the user chose, and the shell names the source. `untrusted` labels always stay.
* **Only the user chooses.** The manifest may suggest an answer, which the shell shows as the agent's suggestion. The choice is stored outside the manifest. No agent-facing route sets it or reports it.
* **It resets when the saved data changes.** An update that adds a document written by the app, or changes the schema of one, makes the app private again, and its approval offers the choice again.
* **A new destination is shown.** When an update adds an external capability to an app marked not private, its approval says that what the user enters can be sent there without asking.
* **It never gives agents access.** Handing a value to an agent goes through M10.
* **It is not retroactive.** Choosing private again applies to later calls. What was already sent cannot be recalled.
* **No setting for all apps.** It would cover apps that do not exist yet.
* **Offer it where it matters.** When a call asks only because of what the user entered, the prompt says so and links to the setting. It never changes the setting itself.

#### Storage

Start with plain files, not a database. One file for each document holds its value, revision counter and record of sources with their labels, and is replaced in one step, as application revisions are in M7. That commits everything a write changes together. Only the daemon's OS user can read the files. Reconsider when documents need partial updates, or when a program writes too often for whole files.

#### Order of work

1. Documents, storage and the whole privacy boundary, with an update refused if it changes the schema of a document that holds data.
2. Seeing and deleting saved data. The first release needs both 1 and 2.
3. The choice between private and not private.
4. Updates that change the schema of a document that holds data.

#### M8 verification gates

| Scenario | Required result |
| --- | --- |
| Cross-agent journal | Create a zero-capability journal, enter a distinctive private value, restart, then have another agent add a calendar view. The shell displays the original entry. No agent-visible response, diagnostic or audit payload contains it. |
| Watchlist | The Markets ticker list survives a reload and a source-only update, and no agent can read it. |
| Not private | With the app private, a quote asks and the prompt says why. Marked not private, quotes run without asking, and an agent still cannot read the watchlist. |
| Real private source | An app marked not private asks again as soon as it gains a sensitive source, and still asks after that source is removed. The shell names it. |
| Reset | An update that adds a field to a saved document makes the app private until the user chooses again. An agent cannot make or see the choice. |
| Agent documents | A view or program cannot write a document that agents can read, by declaration or by a forged request. |
| Existing apps | An app that uses `props_schema`, `output_schema` and `allowed_streams` works unchanged. |
| Own writes | A view that sets a value many times in a row causes no conflict, and the last value is kept. |
| Access and concurrency | Exercise view-only, program-only and shared documents. Deny forged callers, old sessions, cross-installation reads and read-only writes at runtime. Two writers using the same revision produce one commit and one conflict. |
| Trace | A successful write traces back to the revision that made it. |
| Guessing | An agent that submits schemas to test a saved value gets the same answer whether or not the value fits. |
| Deletion | After the user deletes an app's saved data, neither the app nor the files on disk hold it, and no agent-visible response changes. |
| Retention and DIFC | Remove a data source, restart and add an external sink. Retained sensitive and untrusted data still triggers typed confirmation. An incompatible schema cannot destroy the original values. |

#### M8 follow-ups and open questions

* Export and user-controlled backups in the shell. Keep backups separate from the code history that agents can recall.
* Isolated, capability-free migrations authored against old and new schemas. Preview the change locally, bind migration code to approval, validate results transactionally and report only sanitized failures to the agent.
* Extend the NAS demo with editable thresholds, persisted alert acknowledgements and notification deduplication across restarts.
* **[OPEN]** Encryption at rest and key recovery, quota defaults, and retention periods for orphaned documents.
* **[OPEN]** Exact generated state API, fine-grained collection updates and multi-document transactions.
* **[OPEN]** Connecting separate applications. A privacy choice for each document would be useful here, and only here. M8 isolates installations, and M8.5 covers parts that the user approves as one application. If two apps must stay separate, such as mail and news, the starting point is: the reading app asks for a kind of value and the user picks which app supplies it, only the owner writes, labels travel with the value, and a change to the supplying app is checked against its readers. Prefer documents to broadcasts, since a component that was closed misses a broadcast.

### Combined Applications (M8.5)

**Status — planned.** An application can contain other applications. The user approves them together, and they share information through saved state. A home overview can hold the NAS app the user already has, next to a new one for this computer, and both follow the same limits.

A combination is an application like any other, so it needs no format of its own: one more field, `apps`. It replaces an earlier plan in which one application could have any number of named views and programs.

```json
{
  "id": "home",
  "name": "Home overview",
  "version": "1.0.0",
  "purpose": "Watch the NAS and this computer with one set of limits",
  "state": {
    "limits": {
      "schema": {
        "type": "object",
        "properties": { "tempC": { "type": "number" }, "usedPct": { "type": "number" } },
        "required": ["tempC", "usedPct"],
        "additionalProperties": false
      }
    }
  },
  "apps": {
    "nas": {
      "from": { "app": "nas", "revision": 4 },
      "state": { "limits": "limits" }
    },
    "computer": {
      "manifest": { "id": "computer", "…": "a complete manifest, with its own limits document" },
      "state": { "limits": "limits" }
    }
  }
}
```

* **One view and one program at most.** An application that needs more contains more applications. Each one can be written, checked and previewed alone, and the generated types stay as small as they are today. A dashboard with three windows is three small applications.
* **New or copied.** An inner application is written out as `manifest`, or taken with `from`, by ID and revision, from one the user has. `from` copies its manifest and code. It is not a link: a later update of the original changes nothing here until an agent raises the revision, which asks only if it widens access. The copy starts without the saved data of the original.
* **Share through state only.** An inner application has its own documents. Its entry in `apps` can connect one of them to a document of the outer application, and two that are connected to the same one share it. Connected documents must have the same schema, apart from descriptions. Allowing part of a document would raise the question of what happens to the rest when it is written.
* **The outer application only connects.** What an inner one may read or write is in its own `used_by`. The outer one cannot widen it.
* **Adding to an application keeps it the same application.** Its ID, components and documents stay where they are, and only the new part goes into `apps`. Moving them would leave the saved data behind, so the comparison names every component and document that an update moves or removes.
* **Names inside.** The daemon treats the whole as one application whose components are called `nas/view` and whose documents are called `nas/alerts`. Sessions, slots, the trace and the gate use those names.
* **One approval.** The user sees the total once, by part, with what the parts share. A part copied from an application they already use says so, and its access is folded away, not left out.
* **One tile for each view.** The user opens, closes, resizes and arranges them separately. The first time, all of them open. After that, the shell restores the ones that were open. An error in one does not affect the others. Programs are started and stopped by name. Agents cannot tell which views are open.
* **Change one part.** An agent can submit source for one component and leave the others as they are. The result is one new revision of the whole.

#### Must-do — privacy follows shared state

Until now, privacy rules cover a whole application: anything private in it makes every external call ask. In a combination that would punish parts that have nothing to do with each other. Adding a weather window to the NAS app would make every forecast ask, and every restart of a service too.

* Two parts belong together if they are connected to the same document, directly or through other parts. The rules in §4 then apply to each such group as if it were one application.
* Parts that share nothing are no riskier than two separate applications, which is what the user could have installed instead.
* An update that connects two groups can make calls ask that did not before. The approval names those calls and the document that connects them.
* The daemon works the groups out from the manifest. An agent cannot declare that parts are separate.
* The record of sources (M8) belongs to each document, so connecting documents later brings their past along.
* The user's choice between private and not private (M8) applies to each group.

This ships with the first combined application. Loosening the rule later would quietly change what earlier approvals meant.

#### How well agents write it

Measured on 2026-12-26 with `pnpm --filter @wyco/evals eval:manifests` and the local model `qwen4-35b-a3b-gsq-rco-iq3_xxs`: six requests, six times each, in three forms.

| Form | Valid at once | Right access | Too much access | Tokens (median) |
| --- | --- | --- | --- | --- |
| The earlier plan: grants, and a list for each component | 36 of 36 | 31 | 5 | 1260 |
| `used_by`, with any number of named components | 36 of 36 | 30 | 6 | 1177 |
| `used_by`, with applications inside applications | 36 of 36 | 31 | 5 | 1477 |

* **The form made no difference that this could show.** The choice rests on what it does for the user and the daemon.
* **Nesting costs text when parts are new, and saves it when they exist.** For three new windows the manifest was 2.3 times as long as in the earlier plan. For combining two saved applications with `from` it was 0.4 times as long.
* **A vague request mattered more than any form.** Asked for a window to "change the limits", the model also granted control of the fan in 11 of 18 manifests, in every form. When the request said that the window controls nothing on the NAS, it did so in none of 12.
* **Its own summary did not give that away.** In 7 of those 11 the `purpose` texts never mention the fan. So the approval must keep describing access in wyco's words, from the source, and never lean on `purpose`. In 9 of the 11 the model had at least set `confirm`.
* **Adding a part needs a rule.** Before the rules said that an application keeps its ID, components and documents, the model wrapped the existing application in a new one the only time it was tried. With the rule it did not, in 6 of 6.

**A second look removes most access nobody asked for.** The saved manifests that could change something went back to the model with one of two answers. 12 of them held a change the request did not ask for, and each was checked three times. The other 35 were checked once, to see whether anything wanted gets lost. Measured with `eval:manifest-checks`:

| Answer to a valid plan | Unrequested change removed | Anything else lost | Tokens (median) |
| --- | --- | --- | --- |
| "Check its access against what the user asked for" | 35 of 36 | 0 of 71 | 1161 |
| The same, with a list of what the application could change | 31 of 36 | 0 of 71 | 814 |
| The instruction as a rule before the first answer, and no second look | 12 of 18 manifests did not have it, against 7 of 18 without the rule | Not measured | None extra |

* **The list did not help.** It was shorter to answer, but not better. The difference between the two answers may be chance.
* **A rule up front is not enough.** It may help, but a third of the manifests still took the fan.
* **What this leaves out.** Nearly all of it is one misunderstanding, about the fan. The model also had to answer with a whole manifest. A real agent gets this with the generated types, and could go on without looking.

This is one small model, given an example manifest with the rules, and it says nothing about the code written afterwards. Six of a kind is too few to see small differences.

#### M8.5 verification gates

| Scenario | Required result |
| --- | --- |
| Home overview | Combine two approved applications with `from`. Changing a limit in one window changes it in the other, and in both programs, without reopening anything. |
| Finance dashboard | Add a ticker in one window. The trades and chart windows follow. With the group marked not private, no call asks. |
| Late window | Change the selected ticker while the chart is closed. When opened, it shows the current one. |
| Broken part | A view that throws shows its error in its own tile. The others keep working. |
| Least access | The trades window cannot call `finnhub.quote` or write the watchlist, although another part can. |
| Separate parts | The NAS app and a weather window that share nothing: forecasts run without asking. Connect them through any document: every forecast asks, and the approval says why. |
| No way around | A part cannot reach another part's documents or capabilities by a forged request, whatever the manifest calls them. |
| Copy | Updating the original leaves the copy as it was. |
| Added part | Adding a window to the NAS app keeps its limits and alerts. |
| Change one part | A source-only update to one component leaves the code of the others, and all state, unchanged. |

#### M8.5 open questions

* **[OPEN]** Whether the shell should offer to bring the saved data of the original into a copy. Only the user could decide that.
* **[OPEN]** Whether a changed source (M7.5) pauses the whole combination or only the group that uses it.
* **[OPEN]** Whether `wyco.plan_app` should answer a valid plan that can change something by asking for a second look, as measured above, before the user sees it. One sentence is enough, without a list. It saves the user a mistake to catch, and protects nothing by itself: an agent can ignore it.
* **[OPEN]** How deep applications may contain others. One level covers every example so far.
* **[OPEN]** Two parts that open the same stream, such as trades, each start their own subscription and share the application's rate limit. Sharing one subscription would be cheaper.

### Saved Copies (M9)

**Status — planned.** A template is approved once and used many times: one comparison table for laptops and another for flights. Today new props replace the old ones.

A **copy** is a named set of an application's documents, including the agent's. Code, manifest, revision and approval belong to the installation and are shared, so a fix reaches every copy. Each copy has its own values, privacy choice, record of sources and running programs.

* **Isolation.** Bind each open view and running program to one copy. A component cannot list, read or switch copies. Two copies can be open side by side, each with its own tiles.
* **From the shell.** The user can create, name, duplicate, open and delete copies. A new copy starts with empty state. A duplicate keeps the record of sources. Every new copy, including a duplicate, starts private. Deleting a copy permanently deletes its values and needs a separate confirmation.
* **From an agent.** An agent can create a copy by supplying props and a name, and later update the copies it created. It cannot overwrite any other copy. The props rule in §4 applies unchanged.
* **Names are private.** Agents see an opaque ID for each copy they created, and nothing about copies the user made, including how many exist. A name the user gives or changes is never sent to an agent.
* **Updates fit every copy.** Before activation, check the new schemas against the props and state of every copy, not only the open one. The shell names the copies that do not fit. The agent learns only that the update could not be activated.
* **Programs run for each copy.** The user starts and stops a program for one copy at a time. All copies share the app's rate limits. The shell shows the copy's name with its notifications.

#### M9 verification gates

| Scenario | Required result |
| --- | --- |
| Two data sets | Fill one template with laptops, then flights. Both remain, open side by side, after a single approval. |
| Shared fix | A source-only update changes the code in both copies and the values in neither. |
| Private names | Create and rename copies in the shell. No agent-visible response, error or audit payload reveals their names, number or existence. |
| Incompatible copy | One copy that does not fit a new schema blocks activation, and every copy keeps its values. |
| Isolation | A view or program bound to one copy cannot read or write another. |
| Separate choices | Marking one copy not private leaves the others asking. Stopping the program of one copy leaves the others running. |

#### M9 open questions

* **[OPEN]** Every agent props update to an app with private state asks the user (§4), including filling a new, empty copy. A new copy of an app with no capabilities may be safe to exempt.

### Send to Agent (M10)

**Status — planned.** The user can hand an app's data back to an agent, such as a chosen row or an edited plan. This extends the release requests in §4 to state documents.

1. **Ask.** When an agent opens an app, it may name the state documents it would like back. It receives a request ID and nothing else.
2. **Choose.** The shell shows a "Send to agent" button in wyco's own frame around the view. A view cannot draw, press or imitate it.
3. **Preview.** Pressing it shows the exact values, their labels and the agent's stated purpose. The daemon holds that payload, so later edits do not change it.
4. **Collect.** After the user confirms, the agent collects the payload once with `wyco.collect`.

* Always preview. `agent_access` settings do not apply to state.
* Sending covers one copy and one moment. It never gives an agent continuing access.
* Until the user sends something, the agent cannot tell whether they have opened the app or changed anything.
* Labels travel with the payload. Text that came from an `untrusted` source is still marked `untrusted`.

#### M10 verification gates

| Scenario | Required result |
| --- | --- |
| Round trip | An agent fills in a table and the user picks a row and sends it. The agent receives exactly the previewed value, once. |
| Nothing sent | Closing, declining or ignoring the request returns no value and no hint of what was entered. |
| Edit after preview | Changing the value after the preview does not change what is sent. |
| View cannot send | A view that imitates the button, or posts messages to the shell, releases nothing. |

#### M10 open questions

* **[OPEN]** Request lifetime. Release requests expire after 10 minutes and are lost on restart, which is too short for a form the user returns to later.
* **[OPEN]** Sending when no agent asked, and which agent should receive it.

---

## 8. Deferred Open Questions (Post-v1)

1. **[OPEN]** `fire` idempotency / dedup tokens for destructive retries.
2. **[OPEN]** Federated annotation trust / cryptographic vouching (v1 defaults unattested brownfield servers to `untrusted` + `external`).
3. **[OPEN]** Local Unix-socket `~/.wyco/daemon.sock` auto-join for externally launched host apps (v1 uses uniform `wyco.yaml` stdio spawning).
4. **[OPEN]** Networked capability registry vs. local-only federation (v1 is local-only).
5. **[OPEN]** Parameterized/callable program components (`input_schema` → `export default (input) => Observable<Output>`).
6. **[OPEN]** Porting `apps/daemon` to a standalone Go binary if idle memory footprint or zero-runtime distribution becomes a priority.
7. **[OPEN]** User styling for views, in two parts. *Tokens*: the user sets values for the CSS variables views already use (colours, corner radius, font, density), and the shell applies them to every view, including existing ones, without regenerating code. The Tailwind theme in M6.7 uses the same variables. Accept validated values only, never raw CSS, and never expose the colour reserved for wyco's own questions. *Guidelines*: short text about layout and tone that `wyco.plan_app` returns to agents. It only affects newly written code, and agents can read it, so the shell must say so.
