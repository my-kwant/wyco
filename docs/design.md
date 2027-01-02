# wyco — v1 Design Specification

> **Status:** Locked v1 baseline with the agent release policy in §4 (M6.5) and M7 revisions, the M7.5 Environments, and planned milestones M8–M10 in §7. Items marked **[OPEN]** are explicitly deferred beyond v1.
> **Units (2026-12-29):** an app used to have one manifest for a view and a "watcher". Now each is a **unit** with a manifest of its own, and one can use the other. Sections 1 to 6 describe that. The milestones in §7 describe what was built and planned with the older form, and M8 to M10 have to be worked out again. [remodel.md](remodel.md) says what comes next.
> **Date:** 2026-12-21

---

## Executive Brief

**wyco** (*"with your consent, obviously"*) is a local-first consent boundary and persistent software layer for AI agents.

1. **Intent ≠ Consent:** Current agent systems collapse task intent (*"help me plan a trip"*) into blanket data authorization (*"here is your calendar, contacts, and filesystem"*). wyco enforces a strict separation: **intent proposes, consent disposes.**
2. **Agents as Software Builders, Not Data Sinks:** Instead of shipping private data to an inference provider every time a user wants something done, agents read *only capability schemas* and generate durable local **units** (React views, and background programs in Deno) that operate on private data locally—while wyco enforces what data leaves the machine.

**North Star Milestone (The NAS Demo):**
A user writes a custom MCP server for their home NAS (`shares.list`, `files.read`, `metrics.watch`, `service.restart`) using `@wyco/sdk`. They ask an agent: *"Build me a NAS dashboard and alert me if any share hits 90% or temps exceed 75°C."*
* The agent sees **only the NAS capability schemas**—zero bytes of actual files or share contents go to the LLM.
* The agent plans two units, a program and a view that uses it. It receives the daemon-generated `@wyco/*` TypeScript declarations for each, and writes their code.
* The daemon typechecks both (including tier-projected types and the program's output) and bundles them (`esbuild`).
* The user approves both frozen manifests with one click in the **Trusted Shell**.
* The dashboard renders live NAS metrics, files, and alerts inside a strict-CSP sandboxed iframe via `MessageChannel`, the `--deny-all` Deno program alerts locally, and `service.restart` requires explicit confirmation in the Trusted Shell.

---

## Non-Negotiable Architectural Invariants

1. **Honest Boundary, Not Total Gate:** wyco only governs calls routed through it. Ambient harness access (e.g., an agent's direct shell/filesystem access) is *reported* via boundary attestation, never falsely claimed to be blocked.
2. **DIFC Confidentiality vs. Integrity:** `sensitive` (confidentiality), `untrusted` (integrity), and `external` (egress sink) are strictly orthogonal. Labels are never cleared. A user may **release** one exact `sensitive` payload to an agent after previewing it (§4), which does not change the label on its source. Nobody can mark `untrusted` data as trusted (humans cannot reliably audit text for hidden prompt injections).
3. **Vanilla TS/React/RxJS + Static Manifest (No Custom IR or DSL):** Agents write standard TypeScript, standard React, and standard RxJS paired with a manifest. Custom DSLs, custom RxJS operators, and custom React hooks degrade quality on 27–35B local models and are intentionally avoided.
4. **The daemon enforces what it describes.** Generated `@wyco/*` modules guide authors. The daemon checks every call. M7.5 derives the modules, approval display and runtime checks from the same saved Environment.
5. **Browser Isolation Over In-Iframe Crypto:** Never sign messages inside an iframe. Use `sandbox="allow-scripts"` (no `allow-same-origin`, `allow-popups`, or `allow-top-navigation`), strict `default-src 'none'` CSP, and a dedicated `MessageChannel` owned by the Trusted Shell for unforgeable attribution to a unit.
6. **Trusted Shell Owns Consent & Observability:** Approval modals, taint/provenance badges, runtime error logs, `/view/json` inspection, and the switches of background programs *always* render in the Trusted Shell, never inside a generated iframe.

---

## 1. System Architecture

```mermaid
flowchart TD
    AG[Agent / Harness] -->|HTTP / MCP| D[Node/TS Daemon: control plane + gate]
    AG -. "ambient: harness side-channels (attested, not blocked)" .-> DATA[(Person Data)]
    D -->|wyco.yaml stdio MCP| M[MCP Servers / @wyco/sdk NAS]
    D -->|spawns --deny-all workers| DEN[Deno Workers: background units]
    DEN <-->|"stdin/stdout NDJSON IPC (Signal<T>)"| D
    D -->|HTTP + SSE| SHELL[Trusted Shell: approvals, taint, /view/json, kill-switch]
    SHELL <-->|"MessageChannel (port1/port2)"| V["Generated View: sandboxed iframe (default-src 'none')"]
```

### Daemon Functions (`apps/daemon`, TypeScript on Node + Hono)

1. **Aggregator:** Spawns and manages `@wyco/sdk` servers and brownfield third-party MCP servers over uniform stdio transport via `wyco.yaml` using `@modelcontextprotocol/sdk`. *(Optional Unix-socket `~/.wyco/daemon.sock` auto-join deferred to v2.)*
2. **Gate (PEP):** Enforces fail-closed `FieldMask`/reducer projections, the direct agent call policy and release requests (§4), the DIFC rule, frozen manifest scopes, validation of what units send, and rate limits.
3. **Environment Codegen, Compiler & Supervisor:** Generates `@wyco/*` `.d.ts` + runtime shims for each unit (with types narrowed to granted disclosure tiers), typechecks via the TypeScript compiler API (`tsc`) / `deno check`, bundles the code via `esbuild`, and supervises `--deny-all` Deno workers over `stdin`/`stdout` NDJSON IPC.
4. **Attestor & Audit Authority:** Declares governed vs. ambient extent and logs every grant, approval, denial, and release to `DecisionRecord`.

### Runtime Choice Rationale

* **TypeScript on Node (Hono) for `apps/daemon`:** Shares `@wyco/core` Zod schemas directly across the monorepo (zero cross-language struct drift), uses `@modelcontextprotocol/sdk` natively, handles dynamic JSON projection / JSON Schema validation / `.d.ts` generation idiomatically, and runs `esbuild` + `typescript` in-process. Security isolation comes from OS process boundaries (`--deny-all` Deno child workers) and browser sandboxed iframes—not the daemon's implementation language. *(Porting the daemon to a single Go binary remains a clean v2 option once contracts stabilize.)*
* **Deno (`--deny-all`) for Background Units:** Provides mature default-deny containment (`--deny-all`), native TypeScript/V8/RxJS 7 execution, and zero-permission `stdin`/`stdout` NDJSON IPC.
  * **Ruled out for workers:** `goja` (weak ES support, in-process containment risk), `Python` (polyglot schema boundary, loses TS/RxJS uniformity), `Bun` (weaker default-deny sandbox story), Node `--permission` (still experimental/coarser than Deno `--deny-all`).
  * **Fallback:** QuickJS sidecar or OS-level sandbox if Deno's permission model proves insufficient.

---

## 2. Capability Model & Developer DX

Capabilities are MCP tools enriched with these orthogonal axes:

* **Shape (Cardinality):**
  * `request` — 1 response, then complete (`async (ctx, arg) => T`).
  * `stream` — 0..N emissions until complete/cancel (`async function* (ctx, arg) { yield T }`).
  * `action` — does something (`async (ctx, arg) => T | void`). It runs once per call and to its end, even if the caller leaves: cut off halfway, nobody would know what it had done. Everything else is cancelled when the last subscriber leaves. Without an output, it is one `null` on the wire once done, or an error.
* **Labels (DIFC):** `sensitive` (confidentiality) | `untrusted` (integrity) | `external` (egress sink).
* **When an action asks (`asks_when`):** `never` | `tainted` | `always`. Only an `action` has it, and `tainted` counts if it says nothing. An `external` one can't say `never`. Until 2027-01-01, each capability had an `effect` instead. [remodel.md](remodel.md#after-the-switch-asks_when-replaces-effect-built) says why that changed.
* **Disclosure Tiers (Output Narrowing):** Enforced as **projection at the source** by the daemon. v1 uses fail-closed `FieldMask` (`fields: string[]`) + built-in reducers (`exists`, `count`, `full`). Defaults to `{ full: { reduce: "full" } }`.
  * **`FieldMask` Grammar:** Supports dot-paths (`disk.tempC`), nested array paths (`items[].name`), and implicit element-wise projection when the top-level output is an array (e.g., `shares.list` with `fields: ["name", "usedPct"]`). Unknown/missing paths are omitted (fail-closed; never falls back to full output).
* **Input Constraints & Metadata Preservation (Input Narrowing):**
  * `@wyco/sdk` preserves all Zod `.describe(...)` text and validation bounds (`.min`, `.max`, `.regex`, `.default`, `enum`, etc.) into JSON Schema `input_schema` and `output_schema`.
  * Users may further narrow capability inputs via optional `input_constraints` (JSON Schema overlay) in `wyco.yaml` overrides or in the manifest (e.g., capping `targetTempC` at `maximum: 80` or restricting `filesRead.path` via `pattern`).
  * Environment codegen emits descriptions and non-type JSON Schema constraints as **standard JSDoc** (`@minimum`, `@maximum`, `@pattern`, `@default`, etc.) directly into generated `@wyco/*` `.d.ts` files so agents see them during authoring.
  * The daemon gate validates every incoming `invoke` payload at runtime before prompting or forwarding to the MCP server: against `input_schema`, the limits in `wyco.yaml` and those in the grant, each by itself. An application can add limits but never loosen the user's.

### Caller & Channel Semantics

| Caller | Governing Policy | Channel Semantics |
| --- | --- | --- |
| **Agent (direct MCP call)** | Direct agent call policy (§4) | `channel: "agent"` (returns projected data to LLM; `sensitive` results only through an approved release request) **or** `channel: "view_only"` (sends the result directly to Trusted Shell's built-in `/view/json` inspector; not for an `action`; 0 bytes to LLM). |
| **Unit** | Its frozen manifest | Always local (0 bytes to LLM). A manifest has no `channel`. Background units send structured `Signal<O>` streams (validated against their output schema) to the units that use them. Messages to the user go through `core.notify`, which a manifest lists like any capability. |

### Authoring DX (`@wyco/sdk`)

Server authors write *one* handler returning plain data (never `Signal<T>`) using Zod schemas. `request`, `stream` and `action` each fix what the handler may return, so a handler of the wrong kind does not compile. The daemon turns every shape into `Observable<Signal<T>>` at the gate boundary, in one place (`WycoGate.run`).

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

A source for something that two apps would only overwrite for each other, such as a light, also registers `control({ device, state, save, restore })`. Then one app at a time may change it, and wyco keeps track of which one. See [Control of a device](#control-of-a-device).

### Brownfield Overlay (`wyco.yaml`) & Adoption Path

wyco does **not** require a big-bang migration of existing MCP configs:

1. **Additive Day-1 Wedge (`@wyco/sdk`):** Users add `wyco` as one MCP server for sensitive local capabilities (e.g., home NAS, personal files/metrics) where schema-only local dashboards & alerts deliver immediate value with 0 bytes sent to the LLM.
2. **Connect, then Manage** (not built yet, see [What 1.0 Needs](#what-10-needs))**:** wyco reads standard client configs (`claude_desktop_config.json`, `.cursor/mcp.json`, `~/.claude.json`). `wyco connect` starts wyco's own copy of the servers the user picks, so that applications can use them, and leaves the agent's direct tools alone. `wyco wrap <server>` also removes the direct entry, with a backup and `wyco unwrap`, so that the agent's own calls go through wyco. The Trusted Shell reports which servers the agent can still reach directly.
3. **Auto-Mapped MCP Metadata + Just-in-Time Enrichment:** Brownfield servers automatically map standard MCP `ToolAnnotations` (`readOnlyHint` → `shape: "request"`, `destructiveHint` → `asks_when: "always"`, `openWorldHint` → `labels: ["untrusted", "external"]`) and MCP `outputSchema` when present, defaulting unannotated tools fail-closed to an `action` with `["untrusted", "external"]` that asks when `tainted`. All of them count as `sensitive` too, until the user says with `private: false` that the source returns nothing private. Users can refine tiers, labels, or `input_constraints` in `wyco.yaml`. Doing so from Trusted Shell approval modals is not built yet. Local `$ref`s in their schemas are inlined on arrival, so types, disclosure and sample data see the real shape. A tool that replies with `isError` fails the call; its text never reaches a view as data.

```yaml
servers:
  nas:
    command: ["node", "nas.js"]
  github:
    command: ["npx", "-y", "@modelcontextprotocol/server-github"]
    private: false # only used for public repositories
    overrides:
      list_issues:
        shape: "request" # it only reads
        tiers:
          metadata_only: { fields: ["number", "title", "state"] }
```

* **`private`** says whether the source returns private data. `true` adds `sensitive` to every tool. `false` takes back wyco's guess, but not a label that the source declares. A source that has no answer and labels nothing itself counts as private, and the shell says so.
* **`defaults`** apply to every tool of a source. Labels are added to what the source declares and what wyco guesses. `shape` and `asks_when` replace wyco's guess, but never lower what the source declares.
* **`overrides`** name one tool, and are the last word on it.
* **`tier_order`** lists the narrowest tier first. Tiers added without one go before the first that shows more. `exists` and `count` come before chosen fields. It is only the order in which tiers are shown. Nothing is chosen by it, and no rule depends on it.

### Where a Connection Belongs

Anything that holds a connection, a login or a device belongs in a source, which is an MCP server. A mail server keeps the one connection to the mailbox, and apps only see capabilities such as `mail.search` and `mail.send`. wyco doesn't let apps share a connection themselves.

| What | Where it belongs |
| --- | --- |
| Connections, logins, devices | A source |
| Logic and live values that several apps use | A background unit |
| What an app remembers | Its private state (M8) |

* **Code written by agents never sees a credential.** Programs have no network access either, so they couldn't connect by themselves.
* **Access stays precise.** With a shared connection, every app could do all that the connection can. With capabilities, one app may only read and another may only send.
* **Adding a source is the user's decision.** A server runs outside the sandbox, so the user has to trust it. An agent can't add one from inside wyco.
* **A source can't tell the apps apart.** If two of them change the same thing, such as marking mail as read, they affect each other. For a device, [the permit](#control-of-a-device) prevents that.

---

## 3. Two-Layer Reactive Architecture (`Signal<T>` vs. Vanilla RxJS/React)

To keep generated code reliable across **27–35B local models and frontier models**, wyco strictly separates the **system envelope (`Signal<T>`)** from the **model-authored code surface (vanilla RxJS + React)**:

### Layer A: System, Wire & Trusted Shell Surface (`Observable<Signal<T>>`)

* Every capability invocation (`request`, `stream`, `action`), units included, is normalized by the daemon and worker host into `Observable<Signal<T>>` on the wire.
* `Signal<T>` carries per-emission metadata (`value`, `sources[]`, `timestamp`), while stream lifecycle transitions (`pending`, `awaiting_approval`, `live`, `stale`, `rate_limited`, `completed`, `errored`) travel as wire control frames.
* The **Trusted Shell** consumes `Signal<T>` + lifecycle frames directly to display provenance/taint badges, approval prompts, `/view/json`, and kill-switches.
* Because `Signal<T>` is minted and verified strictly at the daemon/host boundary, untrusted JS inside generated units cannot forge provenance or strip labels.

### Layer B: Model-Authored Code Surface (Vanilla RxJS + Vanilla React)

Generated `@wyco/*` shims unwrap `Signal<T>` → plain `T` so models only write standard TypeScript, `'rxjs'`, and `'react'` with a minimal import vocabulary:

* **Imports:** `'rxjs'`, `'react'`, `'@wyco/<server>'`, `'@wyco/units'` (the units that the manifest lists), and `'@wyco/core'` (`notify`, if the manifest lists `core.notify`). No custom RxJS operators or custom React hooks.
* **Deterministic export naming:** Strip the `<server>.` prefix and `camelCase` dotted/snake/kebab segments (`shares.list` → `sharesList`, `metrics.watch` → `metricsWatch`, `files.read` → `filesRead`, `service.restart` → `serviceRestart`). A unit's ID has no server prefix (`nas-alerts` → `nasAlerts`).
* **Everything is a function:**
  * `@wyco/<server>` exports **invokable functions** (`export function`): reads and streams return `Observable<T>`. Actions return a promise, because a second subscriber to an observable would repeat them: `Promise<T>` for one with an output, `Promise<void>` for any other. Output types are **already projected to the granted disclosure tier**, and descriptions + JSON Schema bounds (`@minimum`, `@maximum`, `@pattern`, `@default`) are emitted as JSDoc on functions and properties.
  * `@wyco/units` exports one function for each unit that this one uses. It returns an `Observable` of what that unit sends, typed from its output schema. If that is a shared program that can change something, the function only reads: it sends `null` while the program doesn't run. With `start: true` in the manifest, `gamingMode.start()` runs it.
  * `@wyco/<server>` also exports `inControl()` and `takeControl()` if the unit can change a device that one app at a time may change. See [Control of a device](#control-of-a-device).
  * `@wyco/core` exports what wyco offers itself. So far that is `notify({ level, message })`, which puts a message in the inbox. The daemon drops more than 30 a minute.

Example `.d.ts` returned to the agent by `POST /units/plan` for the view of the NAS Demo:

```ts
// @wyco/nas (invokable capabilities — types projected to granted tiers)
export function sharesList(input?: {}): Observable<Array<{ name: string; usedPct: number }>>;
export function metricsWatch(input?: { intervalMs?: number }): Observable<{ cpuPct: number; tempC: number }>;
export function filesRead(input: { path: string }): Observable<{ content: string }>;
export function serviceRestart(input: { name: string }): Promise<{ ok: boolean; restartedAt: string }>;

// @wyco/units (the background unit that this view uses)
export function nasAlerts(input?: {}): Observable<{ kind: "temp" | "capacity"; message: string }>;

// @wyco/core
export function notify(input: { level: "info" | "warn" | "alert"; message: string }): Promise<void>;
```

### Code of a Unit & Output Validation

* **Every unit default-exports a function.** A view's is a React component that is given the unit's input. A background unit's returns an `Observable<Output>`, built with standard RxJS (`timer()`, `merge()`, `filter()`, `map()`, `switchMap()`, `throttleTime()`, `tap()`). `Input` and `Output` are types in the declarations.
* **Host-owned subscription:** The Deno worker host calls the function, subscribes to the result, forwards emitted values to the daemon, and cleanly unsubscribes on kill.
* **One run for all, without an input.** Such a background unit starts when the first unit follows it and ends shortly after the last one leaves. All of them share the run. The user can switch it on, and then it goes on without any.
* **A program that can change something doesn't start by being followed.** Whoever follows it reads what it sends while it runs, and neither starts it nor keeps it running. Only a unit with `start: true` for it can run it, and that is part of the approval. "Can change something" includes what it runs and starts itself (since 2026-12-31).
* **One run for each call, with an input** or an output of shape `request`. Subscribing starts it and leaving ends it, so the input of one caller can't reach another. It gets the input over `stdin`. An open view or a shared program can have 20 such runs at once. The user can't switch such a unit on, because nobody would give it an input.
* **Compile-time output verification:** The daemon checks the default export against the output schema in the manifest before approval.
* **Runtime output validation:** The daemon validates every value a unit sends against that schema before wrapping it into `Signal<Output>` and passing it on.

```ts
// nas-alerts (Deno worker — pure standard RxJS)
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

export default () =>
  merge(tempAlerts$, shareAlerts$).pipe(tap((a) => void notify({ level: "alert", message: a.message })));
```

### Lifecycle of a unit

1. **Discover and plan.** An agent reads capability schemas and submits the manifests of one or more units. The daemon resolves a candidate Environment for each and returns its TypeScript declarations. Planning grants no access.
2. **Build.** Verify and bundle all of them against those Environments, each after the ones that it uses. If one fails, nothing changes for any. Use synthetic values for preview. The running revision stays in place.
3. **Decide.** The Trusted Shell shows effective access on first install and changes thereafter. Units that wait and need each other are decided together. The daemon records the user's decision or the policy that permits an update automatically (§7, M7 and M7.5).
4. **Run.** The installation selects the active revision. A unit needs a current daemon session. A waiting update, a pause and whether a program is running are separate facts.
5. **Remove.** Only the user can remove a unit. It ends, its folder goes in one step, and with it every revision, decision and environment that no other unit uses. Units that use it pause. Its records stay in the audit log. Its ID is free again, and whoever uses it next inherits nothing.

* **Error-Log Gating:** Runtime errors and `console` output from generated code surface only in the Trusted Shell—never auto-forwarded raw to the LLM (preventing sensitive data leakage via stack traces).

---

## 4. Agent Release Policy, DIFC & Security Controls

> **Status:** Implemented in M6.5 (§7). It replaces the v1 session-exposure model.

wyco controls different things in a direct agent call and in a running unit. One rule says when either has to ask, but only an agent has to be given a result:

* **Direct agent calls.** wyco sees only the calls routed through it. It cannot see the model's context or the harness's other tools, so it does not track what an agent has been exposed to. It decides each time data would leave the daemon.
* **Units.** Every input and output of a sandboxed unit passes through the daemon, so information-flow rules can be enforced over everything it can reach, itself or through others.

### Direct Agent Call Policy

The decision depends only on the capability's labels and `asks_when`, the requested channel, and what the user chose for agents. It never depends on session history. When several rows apply, the strictest wins.

| Direct agent call | Default | What the user sees |
| --- | --- | --- |
| Read with no `sensitive` or `external` label | Allow | Audit entry only |
| `sensitive` read, `channel: "view_only"` | Allow | Result in `/view/json`; 0 bytes to the agent |
| `sensitive` read, `channel: "agent"` | Release request | Exact projected payload, before the agent receives it |
| `external` | `per_invocation` | Exact input, before it is sent |
| Action, `never` | Allow | Audit entry only |
| Action, `tainted` | `per_invocation` | Exact input, before it runs |
| Action, `always` | `typed_confirm` | Exact input, before it runs |
| Starting a program | Allow, if the agent may do all that the program changes itself, and for good. Otherwise `per_invocation` | Its name, and the agent's reason |
| Stopping a program | `per_invocation` | The same |

* **Running and releasing are separate decisions.** A call that is both `external` and `sensitive` needs its input approved before it runs and its result released afterwards. Approving the first does not imply the second.
* **`view_only` is only for what reads.** It changes where a result goes, not what a call does. An `external` read on this channel still needs its input approved.
* **`untrusted` results are marked, not gated.** The label travels with the result so the harness can treat it as data. wyco does not claim to contain what a model does after reading it.
* **A unit is called like any capability,** by its ID, and gives one value. The call is judged by everything that the unit can do, itself and through others. One that would have to ask during its run is refused, because no view is open that could show the question.
* **The run of a private unit tells the agent nothing.** An agent wrote the code, so a failure or a delay could be a message. If the unit can read private data, the agent hears at once that the user has to decide, whatever happens. A failure is held for release like any result. ([remodel.md](remodel.md#messages-and-calls-by-agents-built))
* **The user can choose something else** for each action, on the page "Agents" of the shell: go ahead for good, go ahead for 1 hour, ask, or block. That counts for all agents, and only for what they do themselves. An action that is `always` or sends data out goes ahead for an hour at most, and the shell warns until then. If a source gives a new reason to ask, the choice no longer counts. Agents cannot propose or change any of it through wyco. ([remodel.md](remodel.md#what-agents-may-do-without-asking-built))
* **`agent_access: deny`** in a tool's `wyco.yaml` override keeps agents from it, also if it only reads. It is the last word. Nothing releases `sensitive` results without the user.

### Release Requests

A release request replaces reading first and declassifying later. The user decides while the data is still inside the daemon.

1. **Request.** The agent names a capability, tier, input and purpose. The daemon validates the input and obtains any approval needed to run the call.
2. **Hold.** The daemon runs the call, projects the result to the requested tier and holds that payload. The agent receives only a request ID and a pending status.
3. **Decide.** The Trusted Shell shows the exact payload with its capability, tier, labels and stated purpose. The user releases or declines it.
4. **Collect.** The agent collects a released payload once, using the request ID. The daemon then discards it.

* The released bytes are the previewed bytes. The daemon never re-runs the call between preview and collection.
* A request covers one fixed payload. A `stream` capability must be reduced to a single emission. Continuous access belongs in a unit.
* Request IDs are unguessable and single-use. Held payloads stay in memory, expire after 10 minutes, and are lost on daemon restart. Results over 256 KB cannot be previewed and fail; use a narrower tier.
* A declined or expired request reports only that status. Upstream error text may contain private values, so it goes to the Trusted Shell and the agent receives a generic failure.
* Audit records name the capability, tier, purpose and outcome. They never contain the payload.
* Approval authority belongs to the authenticated Trusted Shell. A `confirmed` value supplied by the caller carries no authority.

Release is final. Once an agent has a payload, wyco cannot recall it or govern where the harness sends it.

### DIFC for Units & Sandbox Controls

* **One rule for every caller** decides when a call needs `per_invocation`, with one part for each label:
  * **Integrity.** If the caller can read `untrusted` data, every action asks that doesn't say `never`. Others may have steered what it does.
  * **Confidentiality.** If the caller can read `sensitive` data, every `external` call asks, reads included. Private data may be in what it sends.
  * An action that says `always` needs `typed_confirm` each time. For the others a click is enough (since 2026-12-29). The manifest can ask for more, never for less.
  * The user can switch each of these reasons off for one unit, in the shell. [remodel.md](remodel.md#what-wyco-asks-about-built) says what ends that choice, and when new code has to wait because of it.
  * An agent's direct call goes by the same rule, as if the agent could read both: it may have read anything before.
  * **Labels go along.** What a unit gets from another one has the labels of everything that the other can read. So a view that uses a private program is private too, and two views side by side don't affect each other.
  * **"Can read", not "has read".** wyco cannot follow a value inside a unit, so it goes by what the unit may read. The approval screen can then say in advance which calls will ask. A unit that may still hold such data after an update counts too: an open view and a program's output are dropped when an update changes what asks, and saved data keeps its labels (M8).
  * **Labels also go down, to a run with an input.** Its calls count what the unit can read and what every unit above it can read. The question appears in the open view that it runs for, and the user's choices for that view count.
  * **A background unit that runs for no view cannot ask.** Nobody is there to answer, so such a call fails and is recorded as denied, unless the user switched the question off. The approval screen says so beforehand, and so do the instructions for agents. Once it happened, the inbox and the list of units say so to the user, until they switch the question or the unit off, or an update replaces it. Agents aren't told (since 2026-12-31).
* **One app at a time** changes a device. See [Control of a device](#control-of-a-device).
* **No Declassification:** Users cannot clear a unit's `sensitive` or `untrusted` labels. From M8, a user decides whether what they enter themselves is private. That choice never clears a label inherited from a source.
* **Inputs:** An agent may freely change the `input` of a view that can only read, private data included. If the view, or a unit that it passes input to, can do something that the agent may not do itself for good, that requires `per_invocation` approval showing the new values, so an injected agent cannot silently steer what is sent or changed.
* **Purpose:** A human-readable reason shown at approval and recorded in the audit log. It is the agent's claim, not a security boundary.
* **Iframe Isolation:** `sandbox="allow-scripts"` (no `allow-same-origin`, `allow-popups`, `allow-top-navigation`) + CSP `default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; img-src data: blob:; form-action 'none';` + dedicated `MessageChannel`.
* **Keyboard:** Only a press or the Tab key moves the focus into a view. The sandbox does not ensure this, and neither does a modal dialog, so the shell does (F6 in [current-state.md](current-state.md)).
* **Deno Containment:** `--deny-all` with `stdin`/`stdout` NDJSON IPC and locally pre-bundled `esbuild` output (zero filesystem, env, or network permissions).

### Control of a device

A source can say that only one app at a time may change what it controls. The permission to change it belongs to a unit and is part of its approval. The permit to do so now belongs to a run, and wyco hands it out while units run:

* **The runs that use the device are a stack, and the one on top has the permit,** for itself and everything that it uses. The first run that makes a change starts it. Once a run ends, the next one goes on, and the source restores what it saved before.
* **Another run is refused** with `NOT_IN_CONTROL`, and the user is asked whether it may go on top: until it is done, for 1 hour, or always from this unit to that one. If not, it goes to the bottom, and has its turn after all others.
* **A press by the user in a view** puts it on top without a question. The shell reports presses, so the code of a view can't make one up. An approved call counts as a press. Whatever the user decides later, with another press, an answer or a lock, outranks it.
* **The user can drop runs from the stack:** all above one of them, or every one. They stay out until the user presses something there, or they start again.
* **The user can lock the device** for some time or until they unlock it. Then no app gets it, and neither does an agent's call that goes ahead without a question.
* **Code can follow `inControl()`** from `@wyco/<source>` to hear whether it has the permit. That never asks for it. `takeControl()` sends the same and does ask, for code that wants to give the device back before its run ends. Neither is a capability, and so neither is part of an approval.

This keeps apps out of each other's way. It is not a protection of private data: whether a call asks is decided as before. [remodel.md](remodel.md#control-of-a-device-built) has the details.

---

## 5. Core Contracts & Streaming Wire Protocol (`snake_case` JSON)

`packages/core` (`@wyco/core`) is the single source of truth (Zod schemas + inferred TypeScript types) imported directly by `apps/daemon`, `packages/sdk`, `apps/mcp-server`, and `apps/web-ui`.

### Core Domain Types

* **`CapabilityDescriptor`:** `id`, `server_id`, `description`, `shape` (`request | stream | action`), `labels` (`sensitive | untrusted | external`), `asks_when?` (`never | tainted | always`, only with `action`), `input_schema`, `output_schema`, `tiers` (`{ reduce } | { fields }`), `tier_order`, `attested`.
* **`UnitManifest`:** `purpose`, `runs` (`screen | background`), `uses` (by ID of a capability or another unit: `tier`, `start?`, `confirm?`, `max_calls_per_minute?`, `input_constraints?`), `input?` (a JSON Schema, only with `screen`), `output?` (`shape`, `schema`, only with `background`). The unit's ID is not part of it. **`UnitPlan`** is what an agent submits: `units`, a map from ID to manifest.
* **`SignalSource`:** `capability_id`, `disclosure_tier_id`, `labels` (`("sensitive" | "untrusted")[]`).
* **`Signal<T>`:** `value`, `sources: SignalSource[]`, `timestamp`.
* **`StreamStatus`:** `idle | pending | awaiting_approval | live | stale | rate_limited | completed | errored`.
* **`ApprovalRequest`** (Trusted Shell only): `id`, `kind` (`agent_call | unit_call | input`), `status` (`awaiting_confirmation | running | awaiting_release | released | collected | declined | failed | expired`), `required`, `target`, `disclosure_tier_id?`, `channel?`, `labels`, `actor_id`, `purpose`, `input`, `payload?`, `shell_error?`, `created_at`, `expires_at`. It carries private values, so it is held in memory and never returned to an agent or audited. Agents see only `pending`, `released`, `collected`, `declined`, `failed` or `expired`.
* **`DecisionRecord`:** `id`, `at`, `actor` (`agent | unit | user | policy`), `actor_id`, `purpose`, `action`, `outcome` (`granted | denied`), `requested_by?` (`actor`, `actor_id`), `trace?`, `details?`. The actor is the agent or unit that made a call, or whoever decided: `policy` is wyco following its own rules without asking. `requested_by` names who had asked, where somebody else decided. A release is recorded as a `granted` or `denied` decision with a `release:<capability_id>` action.

### Unified Wire Frame Protocol

Shared across Deno `stdin`/`stdout` NDJSON IPC, Trusted Shell ↔ Iframe `MessageChannel`, and Daemon ↔ Trusted Shell HTTP POST + SSE:

* **Client → Daemon:**
  * `{ "type": "invoke", "req_id": "...", "capability_id": "...", "input": {} }` (also for following another unit, by its ID)
  * `{ "type": "cancel", "req_id": "..." }`
  * `{ "type": "emit", "value": ... }` (Deno worker host forwarding `export default` emission for daemon validation + `Signal<O>` wrapping)
* **Daemon → Client:**
  * `{ "type": "status", "req_id": "...", "status": "pending" | "awaiting_approval" | "live" | "rate_limited" }`
  * `{ "type": "data", "req_id": "...", "signal": Signal<T> }`
  * `{ "type": "complete", "req_id": "..." }`
  * `{ "type": "error", "req_id": "...", "code": "...", "message": "..." }`

---

## 6. Reference Spec: Plan of the NAS Demo

```json
{
  "units": {
    "nas-alerts": {
      "purpose": "Tell me when a share is nearly full or the NAS gets hot",
      "runs": "background",
      "uses": {
        "nas.shares.list": { "tier": "metadata_only" },
        "nas.metrics.watch": { "tier": "full" }
      },
      "output": {
        "shape": "stream",
        "schema": {
          "type": "object",
          "properties": {
            "kind": { "type": "string", "enum": ["temp", "capacity"] },
            "message": { "type": "string" }
          },
          "required": ["kind", "message"],
          "additionalProperties": false
        }
      }
    },
    "nas-dashboard": {
      "purpose": "Monitor share capacity, browse local files, and restart NAS services",
      "runs": "screen",
      "uses": {
        "nas.shares.list": { "tier": "metadata_only" },
        "nas.metrics.watch": { "tier": "full" },
        "nas.files.read": { "tier": "full" },
        "nas.service.restart": { "tier": "full", "confirm": "per_invocation", "max_calls_per_minute": 2 },
        "nas-alerts": { "tier": "full" }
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
| `packages/sdk` | TS + Zod | `@wyco/sdk` (`createServer`, `request`, `stream`, `action`, Zod → JSON Schema, stdio MCP + wyco metadata) |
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

* **Agent-Seeded Data Views (`props_schema` + `props`):** `components.view` may declare an optional JSON Schema `props_schema` so agents can separate data from code (e.g., comparison tables, calculators, trip planners) and render pure zero-capability views (`capabilities: []`) inside the same strict-CSP iframe. Updating `props` on zero-capability views is frictionless; updating `props` on apps that hold actions, or `sensitive` or `external` capabilities, requires approval showing the new values (§4) so prompt injections cannot silently steer privileged inputs. (Since 2026-12-30, `sensitive` alone doesn't ask, see §4.)
* **Persistent App Store & Cross-Agent Recall (`~/.wyco/apps/<id>/`):** Approved manifests, source files (`watcher.ts`, `view.tsx`), agent-authored `props.json`, and `audit.jsonl` persist on disk across daemon restarts. `@wyco/mcp-server` exposes `wyco.list_apps`, `wyco.get_app` (static manifest/code/generated `.d.ts`/agent `props` only—never private runtime emissions or gated logs), and `wyco.open_app` so any agent harness can recall, focus, or iterate on existing apps.
* **Auto-Exposed Read-Only Non-Sensitive Tools:** `@wyco/mcp-server` automatically surfaces governed capabilities that only read and have neither a `sensitive` nor an `external` label directly in MCP `tools/list` (still routed through the daemon gate so results carry their labels and calls are audited), while keeping actions and `sensitive` or `external` capabilities behind `wyco.catalogue` → `wyco.plan_app` / explicit `wyco.invoke`.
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

* **Workspace.** Open views are tiles the user can reorder, resize or maximize. A view reports its content height, which the shell treats as untrusted and clamps. Layout is kept in the browser. The sizes of tiles are in `packages/core/src/shell.ts`, which the shell, the render check and the guide for agents share. Views share base styles for plain HTML elements in light and dark, so generated views look consistent.
* **wyco asks, programs tell.** One colour is reserved for wyco's own questions and appears outside view frames, where a view cannot draw. A question raised by a view appears attached to that view; every other question appears in the inbox. Notifications are plain text under the program's name, grouped per program, and never styled as a question. Desktop notifications name the sender and omit the content.
* **The panel (2026-12-28).** Reviews open in one panel over the whole shell, the app list included, where no view can draw. It is the place for any later question that needs room, such as the preview in M10. The daemon sends facts, and the shell words and lays out each kind of question itself. There is no way to show arbitrary content in it, because an agent's or a source's words would then appear in wyco's name. Its rules:
    * Only a click of the user opens it. Agents and applications can add a row to the inbox, and nothing more.
    * There is one at a time. Closing it, with Escape too, answers nothing.
    * If the request changes while it is open, the old version stays in view and can't be allowed. The user asks for the new one. The second half of a double click is ignored, since the button to allow may appear under the pointer.
    * What an agent or a source wrote stands in quotation marks, and can't close them.
    * A question about something the user just did in an application stays in its tile.
* **Disclosure.** Approval lists each grant in plain language by the most consequential thing it can do, with the fields its tier withholds blacked out. An update shows changed access first. Previews render every field, reveal invisible characters, and offer the exact JSON.
* **Sources.** Every source is an MCP server listed in `wyco.yaml`, with its own process. There is no second authoring format. A narrower view that a FieldMask cannot express, such as an unread count, is registered as its own capability with its own labels. A source that fails to start is reported in the shell and does not stop the daemon.
* **Keys.** `wyco.yaml` lists the names of the keys a source needs under `secrets`, never their values. Values are kept in `<stateDir>/secrets.json`, readable only by the OS user and not encrypted, or taken from the daemon's environment. A source receives only the keys it lists and a short list of basic variables. The daemon replaces key values in source errors and logs. No route returns key values. Invariant 1 still applies: a process running as the same OS user can read the file.

### What Comes Next (M7–M10)

The original M7 grew to cover several projects. It is now split so that each milestone can ship, and be used, on its own.

| Milestone | What the user gains | Needs |
| --- | --- | --- |
| **M6.7: View Toolkit** (done) | Better-looking views, and agents that can tell when a view is broken | Nothing new |
| **M7: Application Revisions & Trace** | Safe updates, with a record of what changed and who allowed it | M6.5 |
| **M7.5: Environments** | Build, approve and run against the same saved contracts, and invalidate their dependents when they change | M7 |
| **M8: Private State** | Apps that remember what the user enters, without agents seeing it | M7.5 |
| **M8.5: Combined Applications** | Larger apps made of smaller ones that share information | M8 |
| **M9: Saved Copies** | One approved template used for many sets of data | M8 |
| **M10: Send to Agent** | A way to hand an app's data back to an agent, on purpose | M8 |
| **M11: Background Work** | Agents that schedule apps and report on their work, and questions that wait for the user | M8 |

**From the remodel** (decided 2026-12-31): [remodel.md](remodel.md#when-to-stop-and-talk) ends after its step 3. M8 takes over its files and allowing a path, M8.5 its views inside views, and M10 its `for_agent`. The plans for these milestones are still from before the remodel, and have to be compared with its notes before each one starts.

**M11 is only an outline.** It has the schedules, waiting questions and the hat from the remodel, and an inbox for agents:

* **A task that an agent reports on** is one entry that it updates: working, needs you, done or failed, with progress and open issues kept apart. The agent sends facts, and the display chooses the look. So a light can show "finished, with issues open" as a bar that is 80% green, and no agent has to know that.
* **The user can reply there,** and the agent collects the answer. A reply is never an approval, and an agent's words never look like a question from wyco.
* **It comes after M8,** because an inbox has to remember. Before that, it would need storage of its own.

1.0 comes after M8, with the work listed under [What 1.0 Needs](#what-10-needs). M8.5 to M11 follow as 1.x. M8.5, M9 and M10 do not depend on each other. Parts that belong together are combined into one application (M8.5). Connecting separate applications stays an open question (M8).

Three decisions belong to an earlier milestone than the feature they serve, because changing them later would mean migrating stored records or private data:

* M7 identifies every component by name, although an application has at most one view and one program. In a combined application the names are longer, such as `nas/view` (M8.5).
* M8 stores every document under an installation **and a copy**, although only one copy exists until M9.
* M8 records for each document, from the first write, which sources its data may have come from. This cannot be reconstructed afterwards.

### What 1.0 Needs

**Status — draft.** 1.0 is the first version that people other than its author can rely on. It makes three promises:

* An approval keeps the meaning it had when it was given.
* Saved applications, what they remember, approvals and history survive an upgrade.
* The manifest, `wyco.yaml` and `@wyco/sdk` stay compatible until 2.0.

**Who it is for first.** Someone whose agent already uses several MCP servers. They connect those servers to wyco, ask the agent for an application, and go on using it in the browser without the agent.

**M8 is part of 1.0** (decided 2026-12-27). The first plan left it out, because "the tools already hold the data". The first applications that agents built over real sources showed otherwise. A market desk forgot the tickers its user had added, a recorder its incidents, and a news watch which stories it had already reported. No tool holds any of that.

**M8.5 to M10 are not needed,** and follow as 1.x. One set of props for each application is enough to start with (M9). Before 1.0, check that nested applications (M8.5) can be added to the manifest without breaking it.

#### 1. Using the servers people already have

wyco has two jobs here, and only one of them competes with the agent's direct tool calls. So there are two levels, chosen for each server:

| | Connect | Manage |
| --- | --- | --- |
| **What the user gains** | Applications in the browser over tools they already use | Control over what the agent itself reads and does |
| **What happens** | wyco starts its own copy of the server | The agent's direct entry is removed as well |
| **The agent's direct calls** | Go on as before | Go through wyco |
| **Command** | `wyco connect` | `wyco wrap`, and `wyco unwrap` to go back |

**Connect comes first.** An agent that can call a tool directly will do so, and for a single answer that is fine. An application cannot: its code reaches tools only through wyco. Anything the user wants to see, keep or use again therefore comes to wyco without taking a tool away from the agent. wyco's own instructions to agents say so, and name the connected sources. Only the names, which the user chose: descriptions are written by the servers.

**What Connect does not promise.** An approval covers the application, not the agent, which can still reach the same server directly. The shell says this beside each connected server, as invariant 1 requires.

**Connecting**

1. Read the agent's settings and list its servers. Start nothing yet. Name the servers that cannot be connected, and why. Connectors hosted by the agent's provider have no entry to read, so the user adds that service to wyco and signs in there.
2. The user picks servers, and says which ones return private data. A server without an answer counts as private.
3. Copy the command of each one into `wyco.yaml` and its keys into wyco's saved keys. It is a copy, because an agent can often edit its own settings. If the two differ later, the shell says so.
4. Start wyco's own copies and collect their tools. wyco cannot attach to a server that the agent has started. Some servers cannot run twice, and are reported like any source that does not start.
5. Add wyco to the agent's settings, after a backup and after showing the change.

Only the user connects or manages servers, from a terminal or the Trusted Shell. An agent can suggest it, and has no route that does it.

**Managing** removes the direct entry in the same step, with a backup. The agent keeps the tools it knows: the same names and inputs, now offered by wyco. A call that needs the user waits for the answer, instead of returning a request to collect. If a direct entry comes back, the shell names it.

**Two files,** so that collecting tools again never overwrites what the user wrote:

```yaml
# wyco.yaml: the user's own word, and short
servers:
  mail:
    command: ["npx", "some-mail-server"]
    secrets: [MAIL_TOKEN]
    private: true
```

* **`private: true`** adds `sensitive` to everything the source returns, and takes no other label away.
* **The other file is generated,** one for each source. It holds the tools with their inputs, hints and output shapes, where each shape came from, and when. M7.5 saves the same facts for each application, to notice when a source changes, so both formats are settled together.

**Where output shapes come from.** Every MCP tool describes its input. That is enough to list, limit, approve and call it. Describing the output is optional, and a view needs it. In this order:

| From | When | Trusted? |
| --- | --- | --- |
| The server | It declares an output schema | As its other claims are |
| The agent | It has seen an answer, usually from a direct call, and sends the shape with its plan | No. It is checked against every real answer |
| One call that the user runs in the shell | The agent has not seen an answer, or the source is private | It is wyco's own reading of one answer. The user sees the field names before any agent does |

* A tool that answers in prose has the type text. wyco does not guess a structure.
* A shape grants nothing. Labels, `asks_when` and tiers never come from it.
* Fields that a shape does not mention are left out, also under `full`, until the shape is widened. An answer that does not fit fails the call: the user sees what differed, and the agent learns only that it did not fit.
* A missing field always fits, and the generated types say that it can be missing. Only the type of what is there is checked. The trial below shows why.
* A shape covers only fields that someone has seen. A guess about the others is what made answers fail in the trial.
* A proposed shape belongs to the application that brought it. Others are offered it once a real answer has fitted.
* One answer does not show everything, such as fields that are sometimes missing or a list that happened to be empty. Later answers can widen a learned shape, and the user sees any new field names first.
* Names can be data too, as in an object with one entry for each address. The user can mark it as a list of entries, and the names are left out.
* Only tools that read are called to learn a shape. wyco never asks an agent to call a private tool for this.

**What is there today.** Neither command exists. A server is written into `wyco.yaml` by hand, and its keys are saved one at a time with `pnpm secret`. On 2026-12-26 a stand-in for an ordinary third-party server was connected that way: no output schemas, few hints, and tools listed in pages. What it showed, with the fixes of the same day ticked:

* [x] An application that was approved once could read mail and send it on, and was never asked about again. wyco did not know that the mail was private. Now a source counts as private until the user says otherwise.
* [x] `defaults: { labels: ['sensitive'] }`, the example in the README, did not help. It replaced the cautious `external` label, so the sending tool was still not asked about. Now default labels are added.
* [ ] Remote servers do not work. A `url` in `wyco.yaml` is refused, and the daemon does not start. They need HTTP and a sign-in.
* [ ] A tool without an output schema has the type `unknown`, and the render check fills it with a made-up piece of text.
* [ ] Most of the server's tools are not offered to the agent as tools. It has to find them in the catalogue, call `wyco.invoke` and then collect the answer.
* [x] Only the first page of a server's tools was read.
* [x] Only the first part of an answer was passed on. An answer of several parts is now a list, with one value for each part.
* [x] A server that checked whether wyco was still there (`ping`) got no answer. If its message had the same number as a call that was under way, that call failed.
* [x] A server that stopped stayed unavailable until the daemon restarted, and the shell still listed it as connected. Now the shell says that it stopped, and the next call starts it again. A lost call is never repeated. If a tool changed in the meantime, wyco refuses that tool until the user restarts wyco.
* [x] Every call failed to a tool whose schema names a newer version of JSON Schema (2019-09 or 2020-12).

**The trial of proposed shapes** (2026-12-26). Six tools of two real servers were called with public data: five of GitHub's and a search for connectors. Each proposer saw one answer, and its shape was then checked against 16 later answers from other inputs.

| Who wrote the shape | Fits as written | Fits if a missing field is fine |
| --- | --- | --- |
| A plain rule that reads the one answer | 9 of 16 | 16 of 16 |
| The local Qwen model, three tries | 27 of 48 | 45 of 48 |
| The same, told that fields can be missing | 34 of 48 | 45 of 48 |
| One capable agent (Claude), not told | 16 of 16 | 16 of 16 |

* Nearly every misfit was a missing field. Real servers leave out what is empty, zero or unknown: old commits without an `author`, repositories without a `description`, the last page without an `endCursor`.
* The other three were one wrong guess, made in each try: the type of a list that the seen answer did not contain.
* So an agent's shape is good enough to build on, and so is wyco's own reading of one answer. The user's own call stays the exception, for private sources and for tools nobody has called.
* It was a small trial, mostly of one server. It says nothing about tools whose answers change their structure with the input, or that answer in prose.

**To decide**

* **Decided (2026-12-27):** reading counts as sending, with no exception. An application over private mail asks before every search. Letting a source's own reads through was considered, but wyco cannot check where a tool sends its input: one that opens links can send it anywhere. The user can say so for a tool they know, with `effect: none` and labels without `external` in `overrides`. Connect should offer that as a simple choice.
* **[OPEN]** Whether an agent may reopen an application with new props without asking. An input to a view that could send or change something always asks, so "show me the issues of that other repository" is a question every time.

#### 2. Approvals that hold

* [x] M7.5, steps 5 and 6. An application pauses when a source changes what the user approved, and nothing goes on under the old rules.
* [x] M7.5, the two checks left in step 4.
* [x] A manifest that names no tier is refused when there is more than one. The answer lists the tiers and what each shows. The same goes for an agent's own call.
* [ ] Someone else tries to get past the approvals. F5 was found only by checking the plan, and the private mail in section 1 only by trying an ordinary server.

#### 3. Applications that remember

* [ ] M8, steps 1 to 3 of its order of work. The choice between private and not private cannot wait for a later version: without it, a market desk that remembers its tickers asks before every quote, and a news watch that remembers its stories cannot search at all, because a program cannot ask.
* [ ] The form of `state` in the manifest and the generated `@wyco/state` module are settled, since both have to stay compatible until 2.0.
* [ ] Limits for the size of a document and of everything an application saves.

#### 4. Installing and upgrading

* [ ] One command installs wyco without a source checkout. The next one is `wyco connect`.
* [ ] Saved files carry a format version. An upgrade makes a backup first, and an older wyco refuses newer files instead of misreading them.
* [ ] An upgrade from a real 0.9 folder is tested, and so is going back.
* [ ] Tests run for every change, and releases are tagged.
* [ ] One version number. The root package says 1.0.0 and the others 0.1.0. Use 0.9.0 until 1.0.

#### 5. Loose ends

* [x] The two smaller faults left in M7.5, step 1.
* [x] The user can remove an application (§3, Application lifecycle).
* [ ] The faults found on 2026-12-28, in §8 of [current-state.md](current-state.md#smaller-ones). The one that can lock the user out comes first: with six streams open, the browser holds back everything else, answers to wyco's questions included.
* [ ] The render check does not blame a view for a busy computer. Under heavy load it called two working test views stuck, and wyco refuses updates whose view it finds broken.
* [x] A view cannot take the keyboard from another one, or from the shell (F6, found and fixed 2026-12-28). Needed before M8, since people will then type private things into views. In Firefox, a view that keeps trying can still catch a key now and then that was meant for another view.
* [ ] A view can tell that it is waiting for the user (status frames).
* [ ] The README matches the code. It says that the render check never blocks a view.

#### 6. Fewer questions from agents

Too many questions teach people to click through them, or to go back to calling the tools directly. Two settings help. They affect direct agent calls only (§4), so applications keep their rules, and neither depends on M7.5.

* [ ] **"Let agents read private data without asking".** One switch in the shell for all agents, off by default. For people whose agents run on local models, or who don't mind their provider seeing the data. Private results then reach the agent without a release.
    * `external` calls still ask, and so do actions that don't say `never`. A search changes nothing, but its input can carry private data out, whichever model wrote it.
    * `agent_access: deny` still wins.
    * Only the user can change it, in the shell. No agent or application can change it or ask for it.
    * The shell shows that it is on. History records each read as allowed by this setting. Switching it off counts from the next call, and cannot take back what an agent has read.
    * The setup asks: "Does everything your agents read stay on this computer?" wyco cannot check the answer.
* [x] **"Don't ask again for this tool"** (2027-01-01). It became the page "Agents", with a choice for each action (§4). It isn't offered with the question itself yet.
    * It skips only that question. Private results still wait for a release.
    * It is kept apart from `wyco.yaml`, which wyco does not rewrite. `agent_access: deny` there still wins.
    * It ends when there is a new reason to ask.

There is no "allow everything" mode. When an agent's own harness has stopped asking, wyco may be the only one left that does. A switch for each agent can come later, once wyco can reliably tell agents apart.

#### 1.0 verification gates

| Scenario | Required result |
| --- | --- |
| Reading without asking | With the switch on, a private read reaches the agent and is in History. A search, a change and a deletion still ask, and a denied tool stays denied. Switched off, the next private read waits for a release. |
| Don't ask again | The next call of that tool runs, and its private result still waits for a release. Other tools still ask. If the tool says `always` from then on, it asks again. |
| First application | Someone who did not write wyco connects two of their own servers and has an approved application open in the browser, with only the README to help. |
| Connect | The agent's settings gain one entry, wyco, and no other entry changes. The shell says that the agent can still reach the server directly. |
| Manage and back | After `wyco wrap` and `wyco unwrap`, the agent's settings are the same as before. A managed server that is also back in them is named in the shell. |
| Private by default | A server whose question was not answered is treated as private. |
| Collecting again | The generated file changes and `wyco.yaml` does not. |
| Wrong shape | A real answer that does not fit the agent's shape fails the call. Nothing from the answer reaches the agent. |
| Private names | No agent sees a field name learned from a private answer before the user allowed it. |
| Keys | No key value appears in `wyco.yaml`, on screen or in a log. |
| Private mail | An application that reads mail and sends mail asks before each message it sends, without the user editing `wyco.yaml`. |
| Steered change | An application that can read what others wrote asks before every change, also with `private: false`, and its program cannot make one. |
| Stopped source | The shell says that it stopped. The next call starts it again, and other applications go on. |
| Changed source | A source that adds a label or asks more often pauses the applications that use it (M7.5). |
| Remembering | After a restart, a market desk still has the tickers its user added, and once marked not private it gets quotes without asking. A news watch goes on in the background and does not report the same story twice. |
| Upgrade | A 0.9 folder opens with the same applications, props, saved data and history, and asks for no new approval. |
| Daily use | A few weeks with real sources and no new way around an approval. |

**Suggested order.** The faults in section 1 that needed no new design came first, with the trial of proposed shapes. Both are done, and so is M7.5, except for the generated file. Next comes M8, which builds on the saved environments. Then Connect with output shapes, then remote servers, then Manage. Installing and the outside review come last, on the version meant for release.

### View Toolkit (M6.7)

**Status — implemented.** Before M6.7, views could import only React and RxJS, and an agent learned whether its code compiled but not whether it worked.

* **Charts.** Views may import `recharts`. It is bundled only when it is used, since the frame loads nothing from the network. Series colours are the shared variables `--series-1` to `--series-6`, checked for contrast and colour blindness in light and dark.
* **Render check.** After a view compiles, the daemon opens it in a headless browser under the same document, sandbox and CSP as the shell. It returns the visible text, the number of lines and shapes drawn, what the view called, and problems: errors, a blank view, a chart without data, text that is hard to read in light or dark, text drawn over other text, sideways scrolling, an attempt to open another page, and props that are ignored when they arrive late.
    * Every capability, stream and prop value is made up from its schema at the granted tier, or supplied by the agent as `sample_data`. The check never calls a source and never reads runtime data or saved props, so its report holds nothing private.
    * The report is mostly advice, because made-up data can look wrong where real data would not. Since M7, one result refuses a submission: a view that shows nothing, stops responding or leaves its page is `broken`. An agent whose view only shows something for particular values supplies them as `sample_data`. Before calling a view broken for being blank or not responding, the check opens a plain view: if the computer is too busy to show even that, the result is `not_checked`, and the submission goes ahead.
    * An agent can also use the view, and tries its code as often as it needs before the user gets it. See [Drafts](remodel.md#drafts-built).
    * A view is also opened without what is `optional` in its manifest, because the user can turn that off. See [Approval by lines](remodel.md#approval-by-lines-built).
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

**The manifest diff decides when to ask in M7.** M7.5 moves this comparison to resolved Environments. An update whose manifest adds or widens a dependency (a capability, tier, limit, stream or component) requires Trusted Shell approval. A source-only update, or one that only reduces access, activates without asking. It is still a new revision, recorded in the trace and shown in the shell. The remaining risk is accepted: new code can use existing access differently. Existing per-invocation confirmations still apply after installation.

| Identity | Meaning |
| --- | --- |
| Manifest `id` and `version` | Agent-facing name and release label. Neither grants access to an installation. |
| Installation ID | Stable daemon-issued identity for one user's installed application and its active revision. |
| Revision ID | Immutable daemon-issued identity for a verified candidate, bound to its installation, parent revision, complete normalized manifest, sources and executable artifacts by digest. |

1. **Propose.** Target an installation and its current revision explicitly for updates. Keep draft manifests, generated environments, sources and bundles separate from the active revision. An approved program may continue running during review. Runtime grants, props checks and component dispatch use only the active revision. M7.5 also checks its current dependencies.
2. **Verify and compare.** Compile and validate the complete candidate. Show the parent and proposed versions, purpose, changed components and source diff, capability grants, tiers, constraints, confirmations, rates, streams, and output and props schemas. Highlight new egress paths. Source comparison is a follow-up, because a decision covers access and not code. Distinguish daemon-computed changes from the agent's description. Show first-install authority in full.
3. **Decide, when the diff requires it.** Bind the user's decision to the exact candidate and parent. Editing a candidate invalidates its pending approval. Reject stale approvals if another update has activated. Declining an update leaves active code and grants untouched, and returns the draft to the active revision, so that a later small fix does not ask for the declined access again. A newer draft is kept. Agents can see that the last update was declined. Ordinary props updates follow runtime policy without creating revisions.
4. **Activate.** Stop old components, recheck the parent and artifact digests, then atomically switch the active revision and record activation. Revoke old component sessions and subscriptions. On failure, preserve the previous revision and resume prior service where possible. Recovery after interruption must select one complete revision. Restoring an installation does not implicitly start a stopped program.
5. **Trace.** Preserve immutable manifests, sources and artifact identities. Link approval or denial, activation outcome, component starts and capability decisions to installation, revision, component where applicable, timestamp and decision ID. Keep values and raw diagnostics out of audit records. The shell must be able to answer which change granted access.
    * The update that granted an access is the last one that widened it, by the same rules that decide when to ask. It is worked out from the saved revisions, not from the log, for the application as a whole and for each component. If an older revision is damaged, or the source is not connected, the shell says nothing instead of guessing.
    * A call is recorded once it is allowed and before it runs, because a call that fails may still have had effects. Refusals are recorded with a reason, never with the input. A call from an ended session is refused but not recorded, because the daemon no longer knows whose it was.
    * Records of agents' own calls have no revision. Records from before M7 have none either.
    * A decision names who made it and who had asked. Only the shell's credential counts as the user. A revision keeps who submitted it, so the answer survives a restart. The name an agent gives itself is a label and proves nothing. Records from before 2026-12-26 name the app or the agent, also where the user decided.

* **Bind callers at the daemon.** Build on the shell and agent roles from M6.5. Bind iframe and worker requests to host-issued installation, revision and component sessions. Caller-supplied IDs or confirmation flags alone carry no authority. Restrict browser origins and apply the same checks to subscriptions and capability calls.
* **Sessions.** The daemon issues a session for each open view and each running program. A call names only its session, and the daemon looks up the application, component and revision.
    * The shell gets a session only for the exact view it loaded, and only while that is the one in use. A program gets its session when it starts. The view's own code never sees its session.
    * A session ends when an update changes the component's code or access, or what the user is asked before its calls. It also ends when the view closes, when the connection of its page is gone, or when the program stops. Any other update does not interrupt it: the session goes on in the new revision.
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
* **Component names.** An application has at most one `view` and one `watcher`. Combined applications qualify these names by path (M8.5).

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
* Restore a prior revision as a new proposal against current dependencies and active access (M7.5). A past approval alone cannot reactivate it.
* **[OPEN]** Release-label ordering and retention periods for historical artifacts and the audit log. The log only grows. The daemon keeps the latest 5000 records in memory.
* **[OPEN]** Scheduling and automatic restart policy for programs.

### Environments (M7.5)

**Status — done, with follow-ups.** All six steps are built. The follow-ups are the ones that steps 2 and 4 name. Steps 5 and 6 say where the result differs from the draft. See [current-state.md](current-state.md) for the implementation and the original findings.

An agent asks for access in a manifest. The daemon resolves what that access means into an immutable **Environment** for each component. The compiler, approval screen and gate use that same record. A source can change while every line of application code stays the same. The daemon must then know which builds, decisions and running sessions still hold.

For example, changing the colours of a NAS dashboard makes a new revision with the same Environments. Changing when its fan control asks can require a decision with no code change. Removing the watcher's access to private files can require a fresh view even when the view still builds and needs no new permission.

#### 1. Keep the promises made today

F1 to F5 are fixed:

| Fault | What was wrong | Fix |
| --- | --- | --- |
| F1 | An app's own input limits could replace the user's `pattern`, `enum` or `const`. | Check the input against each set of limits in turn. Use the merged one only for the types agents see. |
| F2 | `defaults.labels` in `wyco.yaml` did nothing for real sources, and `defaults.effect` could hide a `destructive` tool. | The user's defaults never lower what a source declares about itself. Default labels are added to wyco's guess, and a default effect replaces it. |
| F3 | A wider tier could go live without asking, because it depended on the order in which the tiers were written. | Compare what the two tiers show, and ask unless values that looked the same under the old one still do. No order has to be trusted. |
| F4 | Two application IDs could share a folder, so planning one could hide the other. | A new ID uses only characters that are safe in a file name, and is refused if it leads to another application's folder. |
| F5 | An open view kept private values from the program, and could send them out unasked once an update dropped the private input. | End a session when an update changes what the user is asked before its calls, and drop what the replaced program sent. This is the part of step 6 that updates need today. |

The history also says who decided and who had asked (T11), which grants (step 4) rely on.

The three smaller faults listed there are fixed too: a lost capability reported as an internal error, a program's lost last value, and a network failure shown as an update. A view now hears that wyco isn't responding. Its live values go on by themselves, and an action that was cut off is never sent again: the view hears that nobody knows whether it was done.

#### 2. Sort the daemon's files

**Done.** The files of `apps/daemon/src` are in six folders: `http`, `gate`, `apps`, `sources`, `build` and `preview`. `index.ts` only starts the daemon; its routes are in `http`, and accepting a submission is in `apps/submissions.ts`. What nothing used is removed, except status frames (§10 there). Splitting `gate.ts` comes later, along the lines in T9.

#### 3. One list of access

**Done.** Each requested capability names the components that use it. Only a decision for the installation can grant it. This replaces `allowed_capabilities`, which repeated the list for each component. This excerpt shows only the access declarations.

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

* **Why not one grant for all.** `nas.fan.setTargetTemp` may be available to the view alone. That limits which code can act. A view can also call it on a timer. Require shell confirmation if each action needs consent.
* **Why not a grant for each component.** The user approves an application, not its parts, and would read `nas.shares.list` twice.
* **`used_by` cannot be empty,** so an application cannot ask for something that nothing uses. Naming a component that does not exist is an error.
* **Widening.** Adding a component to `used_by` asks the user. Taking one away doesn't, also for an action, and leaves the other component's session alone.
* **`entry` and `runtime` are implied** by the names `view` and `watcher`, and may be left out.
* **Existing manifests** are converted each time they are read. Saved files and their digests stay as they are, and the next revision is saved in the new form.
* **An unused grant from the old form** is dropped when it is read. No component could call it, and an application that old has to be allowed again anyway (step 4).
* **The old form is refused** in new manifests, with an answer that says what to write instead. The daemon's own instructions to agents use the new one.

#### 4. Resolve once, save the result

**Done (2026-12-28).** Every update is saved with an Environment for each component. Types, builds, the preview, the approval screen, the comparison of updates and every call go by it.

* **The ID is the digest of the content,** in JSON with sorted keys and a `format` number, so a record can't change and equal contracts share one. The IDs are part of the revision's digest. Records are saved, and read back, before the revision that names them.
* **Rewording changes nothing.** Titles, descriptions, examples and comments are left out of schemas, and the order of `required`, `enum` and `type` doesn't count. A field that the tier holds back is not in the record at all, so a change to it doesn't count either.
* **What a call asks is saved with its reason,** `sensitive` or `untrusted`, and never with the name of a capability that only another component uses.
* **A stream carries the labels of everything its program may read.**
* **`declared` keeps what the source said** apart from what applies. A setting in `wyco.yaml` changes only the second, so the two kinds of change can be told apart.
* **`assumed` keeps the labels, shape and `asks_when` from before the user's settings,** where those changed something. Part of it can be wyco's guess about a tool that declares nothing, and a source can take a guess away without changing anything it declared.
* **Compared.** For ten combinations of apps and settings, the saved record means the same as what it was made from: the same types, passed-on values and input checks.
* **At the start,** wyco prints each capability that is no longer as it was approved. A source that is offline is left out.
* **The approval screen marks a question that changes** because of something else in the update. Adding a news feed makes the fan control ask every time, and the fan stood under "Access that stays the same".

**An update adopts what the source says now,** so it asks if that changes what the user approved: another source or shape, another `asks_when` or label in either direction, a tier that shows more, or other input for an action. Otherwise an agent that restyles an application would drop a protection for the user without a word.

**An application without a readable record doesn't run.** Its record was lost or damaged.

* If the source still says the same, working the record out again gives the same ID, which proves that it is the same record. It is saved again and nothing is asked.
* Otherwise nothing is inferred and no earlier approval is made up. It waits until an agent sends it again and the user allows it. (Until 2026-12-30, wyco also built it again by itself. That was for applications from before there were records.)

**Each decision names where the access came from.** When an update goes live, `installation.json` gets a list with its decision. For each component and capability it names the update that gave the access: this one if it widened it, and otherwise the one that the last decision named.

* The rules are the ones that decide when to ask, so an update that nobody was asked about never appears as the origin.
* Nothing older has to be read. The answer stays the same when an earlier revision is damaged or gone, a source is offline, or a setting changes. Who decided and when is in the decision that the list points to.
* The history and the access panel both use it. For an application they name the last update that gave access to a component that still has it.
* Decisions from before this have no list. It is worked out from the saved revisions, as before, and saved with the next decision. What can't be worked out is left out, and stays unknown until an update widens it.

**An answer has to fit the record.** wyco compares the types in it with the approved schema, before the tier cuts it. If one doesn't fit, the application gets nothing of the answer. It hears that the call did run, so that it doesn't repeat an action, and the shell shows where the types differ, without the values.

* **Only types.** Formats, limits and new fields aren't compared, and neither is anything where the schema gives a choice that can't be told apart by type. A full check would have refused correct answers of ordinary servers: 22 of 40 made-up cases. The aim is to stop another kind of answer, such as an error text in place of a list.
* **Not for `exists`, `count` or an action without an output.** Nothing of the answer itself is passed on.
* **An application is held to its own record.** If a source changes its types on purpose, its answers are held back until an update takes over the new ones. That update asks nothing if no more is shown.

**A source that changes during a build** makes the result worthless: the user would approve the new meaning, with code made for the old one. When the build is done, wyco works out the Environments again. If they differ from the ones it built against, nothing is saved but the draft, and the agent is told to submit it again.

| Record | What it keeps |
| --- | --- |
| Manifest | The author's request, including purpose and which components use each capability. |
| Environment | The resolved contract of one component. Identical contracts can share a record across revisions and installations. |
| Revision | The immutable manifest, sources, component Environment IDs and executable artifacts. Include the IDs in the revision digest. |
| Installation decision | The existing activation or refusal record, extended with the basis for access. A grant belongs to this installation alone. |
| Session | One running component, bound by the daemon to its installation, executable, Environment and current protections. |

**What goes into an Environment**

* The component role and interfaces it consumes or provides, including props, allowed streams, their producers and output schemas. Include the source labels that can reach a consumer through a stream.
* For each capability, its configured source identity, capability ID, call shape, schemas, selected tier and actual projection, labels and `asks_when`. Preserve the origin of source declarations and user overrides separately. Exclude credentials.
* The applicable input constraints, rate limits and confirmation rules. Resolve application-wide obligations before deriving component access. A view may have to confirm an external call because of a watcher even though it cannot call the watcher's source. Include the reason without exposing that source as a callable import.
* From M8, document interfaces and access modes. Keep values, live provenance, counters, user privacy choices and pending decisions outside the shared record.

Use a versioned canonical encoding and hash its contents. Normalize sets and defaults while preserving meaningful order. Exclude descriptions, generated declarations and build tool versions from contract identity. Keep presentation text with the decision where needed for history. Persist and verify referenced records before publishing the revision. A missing or corrupt record blocks execution. Never reconstruct a missing approval from today's catalogue.

**One authoring and execution path**

1. **Plan.** Normalize the manifest and resolve all components against one registry and configuration snapshot. Return declarations generated from the result. The agent can propose changes but cannot select an approved Environment by supplying its ID.
2. **Build.** Use the planned records for declarations, shims, validation and preview. Record source, Environment and toolchain identities for reproducible build selection. If dependencies change during the build, resolve again before accepting the result. Return updated declarations if the author must adapt.
3. **Decide.** Compare the complete proposed set against the active set, including connections between components. Bind the shell answer to the installation, parent, candidate digest and displayed policy. Recheck them at activation. A stale answer cannot authorize a replacement.
4. **Record.** For each capability and component, carry forward the decision that established access or point to the new decision that widened it. Record requester, deciding party, reason and time. Store these references with the installation decision so the shell can explain an old grant offline. Publish the active revision and decision together through the existing slot.
5. **Run.** Resolve the session against the current slot on every call and subscription. Enforce scope, each input restriction independently, confirmation, rate and projection. Check source output against the contract before delivery. Fail closed on a mismatch and keep raw errors local. Direct agent calls still follow §4.

**Automatic updates.** Compare with the active revision, never the union of past grants. A source-only edit keeps the existing access. A proven restriction inherits its origin. Removing write and later restoring it asks again. Preserve M7's explicit review cases, including changed action grants and watcher output schemas. If containment is unknown, ask. A projection is safe to substitute automatically only if values indistinguishable under the old projection remain indistinguishable under the new one. For example, an optional field alone need not reveal whether the object has any other fields.

**Example.** The user approves revision 1 with view Environment A and watcher B. Revision 2 restyles the view, reuses A and B, and replaces only the view session. Revision 3 removes a private input from B. Recompute the view's obligations too. If external calls would now ask less often, retire the old view before allowing calls under the new rules. The original decision still explains the retained grants.

**The gate uses the approved Environment (done).** A call is cut down to the approved tier's fields, whatever the source now calls by that name. The approved labels and `asks_when` decide what it asks, so a source that stops calling something `sensitive` removes no protection. One that becomes stricter pauses the application (step 5). Input has to fit the approved schema and limits, and then what the source accepts now.

**The user's settings are not a source change (done).** What `wyco.yaml` says is the user's own word. It applies at the next start, in either direction, and pauses nothing. Today's settings are applied to what the source said at approval, which the record keeps, and never to what it says now. A source that changes at the same time therefore gains nothing from a settings edit.

#### 5. A source that changes

**Done.** wyco compares when it starts, and when a stopped source starts again, before it lets a call through. For every application, what the user approved is compared with what the source says now, both under today's settings. The result is worked out each time and not saved, so it can't be out of date.

| The source changed | What happens |
| --- | --- |
| A description | Nothing |
| A label removed, an action that asks less often, or one that turns out to only read | Nothing. The approved meaning still applies |
| A label added, an action that asks more often, another shape, or another source for the same capability | **The application pauses** |
| A capability is gone, while its source is connected | **The application pauses.** It has to be revised |
| A schema | Nothing. Input has to fit the approved schema and today's. An answer that no longer fits the approved one is held back (step 4) |
| The fields of a tier, or the tier is gone | Nothing. The record holds what it showed, and that is what is shown |

* **`full` means everything,** including fields that the source adds later. For a tool whose shape was proposed or learned, it means everything in that shape. The approval screen says so. Someone who wants a fixed list chooses a tier with fields.
* **Offline is not a change.** Calls to that source are refused until it is back.
* **Pause.** The slot offers no component while its application is paused, and everything follows the slot: the program stops, the view closes and does not open. Other applications go on. The shell gives the tile a red title bar and shows what changed there, with the ways on:
    * *Accept it as it is.* wyco builds the same code against today's sources and offers it like any update. The review marks what is different.
    * *Have it revised.* An agent submits an update. One that needs nothing new goes live without a question, for example because it does without the changed capability.
    * *Undo the change in the source.* wyco cannot do that. Once the source says the same as before, the application goes on without a question, and an offer that nobody answered is gone.
* **A no holds.** wyco does not offer the same version again after the user declined it, until its sources say something else.
* **A waiting update** is compared too. If a source changed since it was built, it no longer waits. wyco builds it again and offers that, and an answer to the old one is refused.
* **Agents** are told that the application is paused and what changed. Capability descriptions are theirs to read already.
* **No migration (decided 2026-12-27).** An application from before there were records asks for approval again (step 4). An inferred record would claim an approval that nobody gave.

**Different from the draft**, decided while building it:

* **No new chain.** The draft started a new chain of revisions with a full approval. The accepted version is now an ordinary update with the paused one as its parent. The review can therefore show only what changed, and the rest is still traced to the approval it came from.
* **No automatic successor.** The draft rebuilt an application after a compatible schema change. That would add revisions that change nothing for anyone. The view keeps working or shows an error, and its agent can send an update.
* **No union of old and new.** Step 4 added what a source became stricter about to the approved access. Such a change now pauses the application, so calls go by the approval alone.

**What this cannot see.** wyco compares what a source says about itself. A source that behaves differently without saying so goes unnoticed, and so does one that changes its list of tools while it runs, until it is started again. Pauses are printed to the daemon's log. They are not part of the trace, which records decisions.

#### 6. Invalidate running dependents safely

An Environment records what code may read. A running view can remember what it already read. Losing a permission cannot make those earlier values easier to send.

**Done.** One rule covers most of it: a session belongs to one version of its component, and that version includes what its calls ask. When the version changes or the application pauses, the session ends.

* **With the session go** its subscriptions, the questions it asked, and what the user allowed but it had not done. Values its program sent are dropped at once, even if the program had already stopped. An action already sent to the source may finish. It is never repeated.
* **A call that waits for its source to start again** was allowed by what the source said before. If any of that changed, the call is refused, even if its own tool is the same.
* **Programs** start again only if they ran until the pause and the application goes on as it was. After a new approval the user chooses, with "Allow and start".
* **Pending props** are withdrawn when the view they were meant for is replaced or paused.
* **An agent's own question** about a capability is withdrawn when that capability changes. The agent gets "expired" and can ask again.
* **Views** of a paused application close and start afresh. Anything typed into them is lost. A view that is only outdated stays, as before, until the user reloads it.

**Implementation order.** First persist resolved records alongside the current declarations and compare both paths on fixtures (done). Next switch builds, disclosure and the gate together, and retire the old lookup paths (done). Carry the grant origins forward at activation (done). Finally enable reconnect checks and session invalidation together (done).

**What this replaces**

| Today | M7.5 |
| --- | --- |
| `generateComponentEnvironment` reads the live registry to produce types | Resolve the Environment once. Render declarations and runtime bindings from it. **Done.** |
| Manifest comparison, `widensAccess` and a reverse walk in `grantedBy` | One comparison supplies the approval reasons and the origins to persist at activation. **Done.** |
| Separate tier interpretations in projection, type generation and shell disclosure | One projection description with shared examples for values, types and the shell. |
| Per-call registry scans for application labels and a component key recomputed from source and grants | Compute static obligations and component identity at resolution. Check current bindings, dynamic protections and quotas at use. |
| A second frozen manifest in app metadata and one `lifecycle` flag | Derive installation and waiting status from the slot, validity from dependencies and liveness from the supervisor. |

Keep the revision store, slot, session registry, decision log and one-use approval broker. Extend their existing records. No separate permission tree, transition store or second approval service is required.

#### Later: new combinations

The risk is often in a combination: reading private files is fine, and so is sending to the web, but one application with both can send the files out. Grants record which capabilities were allowed together. The approval screen could use that to say "You have allowed each of these before, but never together".

* **It informs the question and never answers it.** Allowing A with B, and B with C, says nothing about A with C. Another application always asks.
* **Capabilities joined by shared state count as one combination** (M8.5). Otherwise two harmless applications could form the risky one between them.
* **[OPEN]** Whether the user can turn a combination into a standing rule, so that it needs no question. Not before the number of questions becomes a problem.

#### M7.5 verification gates

| Scenario | Required result |
| --- | --- |
| The user's limits | With `pattern: ^/media/` in `wyco.yaml`, no manifest gets another path through. |
| Background program | A program cannot call a capability that only the view uses, by declaration or by a forged request. |
| Damaged record | An app whose record can't be read runs only if the source still says the same. Otherwise it waits for a new version and the user. |
| Worse meaning | After a source connects and says that a capability now always asks, every app that uses it is paused before its next call. Others are not. |
| Redefined tier | A source adds a field to a tier with fields. Apps approved before do not receive it, and are not paused. |
| Dropped label | A source stops calling a capability `sensitive`. External calls of an app that uses it still ask. |
| Reworded | A source changes only a description. Nothing is paused or asked. |
| Shared environment | Two apps use the same environment. Approving one does not approve the other. |
| Change undone | The source returns to its old meaning. The app resumes without a new approval. |
| Accepted | After accepting, the history shows a new update, the revision it came from, and who allowed what. What did not change is still traced to its first approval. |
| Offline source | Restarting without the source pauses nothing. |
| Edit and restrict | Restyling reuses both Environments. Removing write then adding it back asks again. The shell can trace each retained grant offline. |
| Scope of invalidation | A change to a tool no component uses leaves all sessions alone. Repeated reconnects create no revisions. |
| Surviving view | Remove a watcher's sensitive input while a focused view holds its last value. The old view cannot send under weaker rules. A new view cannot replay it, even if the watcher had already stopped. |
| Stale answers | A source changes during review or a view is replaced while props await approval. The old answer cannot authorize the changed target. |
| Projection | For objects with optional fields, selecting one field need not reveal existence. For strings, count cannot distinguish empty from nonempty. Both changes to `exists` require review. |
| Recovery | A missing or damaged Environment blocks execution, unless working it out again gives the same ID. Otherwise the user has to allow the app again. |
| Restyle after a change | A source drops a label, then an agent sends new colours. The update waits for the user, and until then the app asks as before. |
| No tier named | A manifest names a capability with two tiers and no tier. It is refused, and the answer says what each tier shows. |
| Another kind of answer | A source returns an error text where a list was approved. The app gets none of it, and the shell says where the types differ. After an action, the app hears that it did run. |
| Change during a build | A source changes while an update is built. The update isn't offered, and submitting it again builds it against the new meaning. |
| Removed app | The user removes an app while it is being built and while its program runs. Both end. An agent that plans an app with the same ID finds nothing of the old one, and an agent can't remove an app. |

### The look of a tile

**Built on 2027-01-01, before M8.** However an app looked, the title bar above it stayed white or gray, so it never seemed to belong to it. Agents only knew of the title bar from a sentence, and their pictures ended at the edge of the view.

* **A view can name four colors** in `look` of its manifest: background, text, line and accent. wyco paints the title bar with them, and the base styles of the view follow from them. With `dark_colors`, there is a second set for dark mode. With `edge_to_edge`, the view loses the space around it.
* **wyco still draws the title bar.** A view supplies colors and nothing else: no code, picture or title. Questions, a paused app and the labels that say who has the light keep the colors of wyco.
* **Some colors are refused:** those that are hard to read, and backgrounds too close to the yellow of a question, the red of a stopped app or the orange of the warning about agents.
* **A new look needs no approval.** It gives no access.
* **The picture from `wyco.try_unit` shows the whole tile.**

**Not part of it:** fonts, pictures in the title bar, a look that changes while the app runs, and a theme for the app list and the inbox. That last one belongs to the user, because these show all apps.

### Private State (M8)

**Status — planned for 1.0,** apart from step 4 of the order of work. To be worked out again for units, where a saved document is [a unit of its own](remodel.md#files). An application can remember what its user enters. An agent can build and later revise it without seeing that information. The manifest defines what the application may retain. Private values belong to the installation and survive changes of revision, daemon restart, and change of authoring agent.

#### Must-do — typed documents for views and programs

Add optional top-level `state` to `ApplicationManifestSchema`. Each named document has a JSON Schema, and `used_by` says which components may `read` or `read_write` it, as it does for capabilities (M7.5). The documents a component may use, with their schemas and access, are part of its environment. Access defaults to none. Reject undeclared references, unknown modes and names that cannot be mapped unambiguously to generated exports. The manifest declares documents, and may give one a starting value. It never holds what was saved.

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
      "initial": { "limit": 0, "spent": 0 },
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

Generate a component-specific `@wyco/state` module using ordinary TypeScript and RxJS. For example, a view can derive what is left with `budget.changes$.pipe(map(b => b.limit - b.spent))`. Only the view gets a writable budget. The following API illustrates the required semantics. Exact names remain open.

```ts
// `undefined` only for a document without a starting value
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

* **Starting values.** `initial` is what a document holds until something is saved in it, such as the first tickers of a watchlist, so its readers never see it empty. It has to fit the schema, and only documents with the writer `app` can have one.
    * **It never replaces what was saved.** It is not written to the document. An update that changes it shows only in documents nobody has written to, and a document the user deletes goes back to it.
    * **Changing it asks nothing,** because the agent wrote it and it gives no access. No answer to an agent says whether it is still in use, since that would tell whether the user has saved something.
    * **Whether there is one belongs to the environment,** because the generated types depend on it. The value does not.
* **Props are an agent document.** `props_schema` stays as the short form: it declares one document with `writer: "agent"`, which the view receives as its React props. Agent updates follow the props rule in §4. The view follows changes like any other document, so data that arrives late needs no special handling.
* **Programs write documents.** A program gives views its results through state, so new programs need no `output_schema` and new views no `allowed_streams`. Both keep working in existing apps, including the replay of recent output. A program that needs a history, such as a list of alerts, saves a list.
* **Address.** Store each document under its installation, copy and name. Issue one default copy per installation and bind component sessions to it. Nothing in the generated API mentions copies. A fresh install with the same manifest ID starts empty.
* **Read and observe.** A subscription emits the current committed value, then subsequent commits in order without a gap. An absent value is the starting value, or `undefined` in TypeScript if there is none, distinct from JSON `null`. Use an explicit absence marker on the wire. Unsubscribe on unmount, stop or revocation.
* **Commit.** Each document has its own revision counter, managed by the daemon and independent of application revisions; a write never creates an application revision. The daemon checks the active component grant, schema, size limits and expected revision on every write. Commit the value, incremented revision, provenance and trace metadata together before publishing. Reject stale writes with a conflict so the caller can reread. Never silently overwrite a concurrent edit. A write grant permits replacement of the whole document. Explain this scope at approval.
* **Evolve.** Preserve compatible values across updates. Reject activation if retained values fail a proposed schema, including when a removed document is declared again. Removing a declaration revokes access and retains the data. M8 can ship without automatic migrations.
* **A changed schema always asks.** An update that changes the schema of a document written by the app needs a decision, even if it widens nothing. Otherwise an agent could learn a saved value by guessing: submit a schema that only one value fits, and see whether the update goes live. The agent is told that the update waits, whatever the data. Only the shell shows whether the saved values fit, and an update that cannot be activated for that reason looks to the agent like one that was not allowed.
* **Extend M7.** Declaring a document, or widening a component's access to one, counts as widening the manifest and asks the user. Comparison shows state schemas and highlights new readers of existing data and new writers. Activation waits for old writers to finish and checks compatibility with current values. The trace records the document name and revision of each write, so the shell can answer which implementation last wrote a document. Declining an update or failing to activate it leaves values untouched. Restoring a prior revision checks compatibility with current values and never brings back old ones.

#### Must-do — enforce the privacy boundary

These ship with the first stored value. None can be added later.

**Reuse the component Environment.** Generate document imports and enforce read and write modes from the same entries. A schema or mode change goes through M7.5. A value edit advances only the document counter. When provenance or a privacy choice changes, recompute the affected sessions' protections before delivering the new value or accepting another external call. Apply stricter rules immediately. If rules relax, retire readers that may still hold earlier values. Neither case needs a new build or an agent-visible change to the Environment ID.

* **Separate storage and recall.** Use a daemon-owned private store outside the recallable application record. Agents may retrieve declarations, generated types, implementation and agent-written documents. Exclude private values, value-derived previews, runtime emissions and raw validation errors from MCP, list/open responses, agent events and diagnostics. Keep state activity out of agent-visible app timestamps. The v1 ambient-access limitation still applies.
* **Check every access.** Apply M7's component sessions to state reads, writes and subscriptions.
* **Let the user see and delete it.** The shell shows what each app has saved, and can delete one document or everything an app holds, including documents that no revision declares any more. Deleting takes a separate decision, names what goes, and cannot be undone. Agents are not told.
* **Preserve information flow.** Privacy applies to the application as a whole, like the rules in §4: any private data makes every external call ask, and any untrusted data makes every change ask. In a combined application it applies to the parts that share state (M8.5). Treat state access as privileged even with zero capabilities, and an app with saved state as privileged for props updates (§4). Keep a record with each document of every source that the components writing it could read, with their labels. An app's rules use the records of all its documents together. They are kept apart from the first write because M8.5 needs them for each document, and one record could not be split later. Keep them across edits, restarts and upgrades, and include it in daemon-minted signals and application DIFC checks. If a record is incomplete, assume sensitive and untrusted. Removing the original capability must never make retained information safe to send externally, or safe to act on.

#### Must-do — let the user label what they enter

Without this, an app that keeps a watchlist and calls Finnhub would ask before every quote, because the watchlist counts as private (§4). The user knows whether a list of tickers is private. wyco does not.

For each app that writes state and makes external calls, the shell offers one choice about what the user enters: **Private**, the default, or **Not private**: this app may send it to online services without asking. The user can choose at approval and change it later in the app's settings.

It is one choice for each app because one private document is enough to make every external call ask. A choice for each document would have no effect until all of them agreed.

* **It covers what the user enters.** If the app can read a sensitive source, such as mail, or its saved data may have come from one, it keeps asking whatever the user chose, and the shell names the source. `untrusted` labels always stay, so an app that may have saved what others wrote keeps asking before every change.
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

1. Documents, storage and the whole privacy boundary, with every update refused that changes the schema of a document the app writes. Whether the document holds data makes no difference, because the refusal would tell the agent.
2. Seeing and deleting saved data.
3. The choice between private and not private. 1.0 needs 1 to 3.
4. Updates that change the schema of such a document. Until then, an agent that needs another shape adds a new document.

#### M8 verification gates

| Scenario | Required result |
| --- | --- |
| Cross-agent journal | Create a zero-capability journal, enter a distinctive private value, restart, then have another agent add a calendar view. The shell displays the original entry. No agent-visible response, diagnostic or audit payload contains it. |
| Watchlist | The Markets ticker list survives a reload and a source-only update, and no agent can read it. |
| Starting value | A new watchlist shows the tickers from the manifest. Once the user removes one, neither a restart nor an update with other starting tickers brings it back. After the user deletes the saved list, the starting one shows again. |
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
| Dynamic privacy | A write adds sensitive provenance. The next external call asks, with no rebuild, changed declaration or agent-visible activity. |

#### M8 follow-ups and open questions

* Export and user-controlled backups in the shell. Keep backups separate from the code history that agents can recall.
* Isolated, capability-free migrations authored against old and new schemas. Preview the change locally, bind migration code to approval, validate results transactionally and report only sanitized failures to the agent.
* Extend the NAS demo with editable thresholds, persisted alert acknowledgements and notification deduplication across restarts.
* **[OPEN]** Encryption at rest and key recovery, quota defaults, and retention periods for orphaned documents.
* **[OPEN]** Exact generated state API, fine-grained collection updates and multi-document transactions.
* **[OPEN]** Files, such as photos the user adds. No application has needed one yet. Until then, `state` only has to be able to take them later without breaking. The starting point is: a named collection instead of a directory, handles that wyco gives out while the application runs and checks on every load, and nothing about the files in an Environment, which agents can see and applications share. Files that an agent supplies, such as icons, belong to the revision like its source.
* **[OPEN]** Connecting separate applications. A privacy choice for each document would be useful here, and only here. M8 isolates installations, and M8.5 covers parts that the user approves as one application. If two apps must stay separate, such as mail and news, the starting point is: the reading app asks for a kind of value and the user picks which app supplies it, only the owner writes, labels travel with the value, and a change to the supplying app is checked against its readers. Prefer documents to broadcasts, since a component that was closed misses a broadcast.

### Combined Applications (M8.5)

**Status — replaced by the [remodel](remodel.md#composition),** where a unit uses other units. An application can contain other applications. The user approves them together, and they share information through saved state. A home overview can hold the NAS app the user already has, next to a new one for this computer, and both follow the same limits.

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

Until now, privacy rules cover a whole application: anything private in it makes every external call ask. In a combination that would punish parts that have nothing to do with each other. Adding a weather window to the NAS app would make every forecast ask, and every change to the fan too, because forecasts are written by others.

* Two parts belong together if they are connected to the same document, directly or through other parts. The rules in §4 then apply to each such group as if it were one application.
* Parts that share nothing are no riskier than two separate applications, which is what the user could have installed instead.
* An update that connects two groups can make calls ask that did not before. The approval names those calls and the document that connects them.
* Resolve document aliases to the same document identity before deriving component Environments. Use those dependency edges to find connected groups, including indirect connections. The grouping is derived and needs no second policy manifest. A copied component brings no approval from the original installation.
* Compare both the old and new groups on a wiring change. Joining groups requires review of new information paths even when the capability lists match. Splitting groups follows M7.5 session invalidation and keeps the history of each document.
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
| Disconnect | Split a shared group. Old readers cannot use weaker rules and retained documents keep their source history. |

#### M8.5 open questions

* **[OPEN]** Whether the shell should offer to bring the saved data of the original into a copy. Only the user could decide that.
* **[OPEN]** Whether a changed source (M7.5) pauses the whole combination or only the group that uses it.
* **[OPEN]** Whether `wyco.plan_app` should answer a valid plan that can change something by asking for a second look, as measured above, before the user sees it. One sentence is enough, without a list. It saves the user a mistake to catch, and protects nothing by itself: an agent can ignore it.
* **[OPEN]** How deep applications may contain others. One level covers every example so far.
* **[OPEN]** Two parts that open the same stream, such as trades, each start their own subscription and share the application's rate limit. Sharing one subscription would be cheaper.

### Saved Copies (M9)

**Status — planned.** A template is approved once and used many times: one comparison table for laptops and another for flights. Today new props replace the old ones.

A **copy** is a named set of an application's documents, including the agent's. Code, manifest, revision and approval belong to the installation and are shared, so a fix reaches every copy. Each copy has its own values, privacy choice, record of sources and running programs.

**Resolve once per revision.** Every copy uses the same compiled Environments. Bind document names, privacy choices, provenance, pending decisions and stream replay to the copy at session creation. Reuse M8's checks with that copy's data. A privacy change in one copy leaves the others alone. A changed source contract is checked once for the shared revision, then enforced for every affected copy.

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
| Shared build | Both copies use the same Environment ID. Neither can receive the other’s replayed stream or pending decision. |

#### M9 open questions

* **[OPEN]** Every agent props update to an app with private state asks the user (§4), including filling a new, empty copy. A new copy of an app with no capabilities may be safe to exempt.

### Send to Agent (M10)

**Status — planned.** The user can hand an app's data back to an agent, such as a chosen row or an edited plan. This extends the release requests in §4 to state documents.

**Reuse the release request in §4.** Resolve the requested documents against the installation, copy and active revision. The shell owns the request. No Environment gains an agent-readable document or a send capability. Bind the preview to the intended recipient, copy, document identities, labels and exact serialized payload. Recheck the binding before confirmation. Invalidate a pending preview on copy deletion or a change to the relevant access or privacy rules. An ordinary value edit leaves the snapshot intact.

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
| Changed authority | Delete the copy or withdraw relevant access before confirming. The old preview cannot be released. A successful send leaves every Environment unchanged. |

#### M10 open questions

* **[OPEN]** Request lifetime. Release requests expire after 10 minutes and are lost on restart, which is too short for a form the user returns to later.
* **[OPEN]** Sending when no agent asked, and which agent should receive it.

---

## 8. Deferred Open Questions (Post-v1)

1. **[OPEN]** Idempotency / dedup tokens for repeating an `action`.
2. **[OPEN]** Federated annotation trust / cryptographic vouching (v1 defaults unattested brownfield servers to `untrusted` + `external`).
3. **[OPEN]** Local Unix-socket `~/.wyco/daemon.sock` auto-join for externally launched host apps (v1 uses uniform `wyco.yaml` stdio spawning).
4. **[OPEN]** Networked capability registry vs. local-only federation (v1 is local-only).
5. Parameterized/callable programs: planned in the [remodel](remodel.md#step-2-planned), as units with an input.
6. **[OPEN]** Porting `apps/daemon` to a standalone Go binary if idle memory footprint or zero-runtime distribution becomes a priority.
7. **[OPEN]** User styling for views, in two parts. *Tokens*: the user sets values for the CSS variables views already use (colours, corner radius, font, density), and the shell applies them to every view, including existing ones, without regenerating code. The Tailwind theme in M6.7 uses the same variables. Accept validated values only, never raw CSS, and never expose the colour reserved for wyco's own questions. *Guidelines*: short text about layout and tone that `wyco.plan_units` returns to agents. It only affects newly written code, and agents can read it, so the shell must say so.
