# Concepts: Relating wyco to Established Security & Systems Models

wyco uses plain words in its interface and code—*unit*, *environment*, *run*, *permit*, *asks*—so that approvals stay readable to people and manifests stay reliable for models. For a technical or security reader, this document maps wyco's ontology onto established computer-science and systems concepts, and highlights where wyco **deliberately diverges** from the classic model.

For the full specification, see [design.md](design.md). For what the code implements today and where it is heading, see [current-state.md](current-state.md) and [remodel.md](remodel.md).

---

## The Mental Model in One Paragraph

wyco is a **local-first capability microkernel and consent boundary** that turns AI agents from *data sinks* into *software builders*. It is neither a sandbox around an LLM harness nor a dynamic taint-tracking VM. Instead, it splits the threat model cleanly in two:

* **External agent harnesses (perimeter model):** wyco cannot observe an agent's context window or direct tools, so every external agent is treated as maximally tainted (`sensitive` + `untrusted`). Direct calls are governed per invocation by blast radius, source-side output projection, and exact-byte preview/release.
* **Sandboxed units (white-box mediation):** Every call made by an agent-authored React view (strict-CSP iframe) or background program (`--deny-all` Deno worker) crosses the daemon gate, where static information-flow rules, pinned capability meanings, and device permits are enforced.
* **The user's browser (Trusted Path):** Only the paired Trusted Shell can approve units, confirm calls, release private payloads, or assert a physical user press.

---

## Ontology Rosetta Stone

| wyco Term | Established Concept | How wyco Uses It | Where wyco Deliberately Differs |
| --- | --- | --- | --- |
| **Source & Capability** | **Syscall interface** (typed RPC + metadata) | An MCP server's tool enriched with cardinality (`shape`), data-flow `labels`, when an action asks (`asks_when`), schemas, and disclosure `tiers` ([capability.ts](../packages/core/src/capability.ts)). | Carries **source-side output projections** (`FieldMask`, `count`, `exists`) enforced at the gate before untrusted code or an LLM sees bytes. |
| **Unit** (`screen` / `background`) | **User-space process / Fuchsia component** | Isolated React iframe (`default-src 'none'`) or `--deny-all` Deno program paired with a static manifest ([manifest.ts](../packages/core/src/manifest.ts)). | **Dual nature:** an approved background unit *becomes* a capability (`server_id: "units"`) usable by other units and agents. Its *author* (the LLM) is also untrusted. |
| **Manifest (`uses`)** | **Plan 9 namespace + Object-Capability (ocap) attenuation** | Explicit allowlist of capabilities and other units, optionally narrowed by disclosure tier, rate limit, and `input_constraints`. Zero ambient authority. | Access only narrows down the composition tree; a unit can never shadow or replace a name for the units it uses. |
| **Environment** | **Content-addressed capability lockfile** (Nix + DI scope) | Immutable snapshot of what every capability in a manifest *meant* at approval time: shape, labels, `asks_when`, projected tier fields, and input/output schemas ([environments.ts](../apps/daemon/src/gate/environments.ts)). | Classic ocaps bind to a *name or handle*; wyco pins **meaning** so an upstream MCP server cannot silently widen a tier or drop a label after approval. Units pause automatically on drift. |
| **Labels & `reasonsToAsk`** | **Static 2-bit DIFC** (HiStar / Flume) | Orthogonal confidentiality (`sensitive`), integrity (`untrusted`), and egress sink (`external`), evaluated by one rule across units and agents ([difc.ts](../apps/daemon/src/gate/difc.ts)). | **Static "can read", not dynamic "has read"** (so every prompt is predictable upfront), and **no label clearing or endorsement**—only single-payload release or explicit per-unit prompt toggles. |
| **Disclosure Tiers & Release Request** | **Least-privilege projection + human-in-the-loop declassification** | Daemon projects responses to the granted tier; direct `sensitive` agent reads are held in memory for user preview before collection ([approvals.ts](../apps/daemon/src/gate/approvals.ts)). | **No TOCTOU re-execution:** the payload an agent collects once is byte-for-byte the payload the user previewed. |
| **Trusted Shell & `ReportedPress`** | **OS Trusted Path** (Qubes window chrome / SAS) | Paired browser frame owning approvals, focus arbitration ([viewFocus.ts](../apps/web-ui/src/viewFocus.ts)), and a dedicated `MessageChannel` per view. | Views are **not** trusted human UI—only shell-verified physical clicks/keypresses carry human authority. |
| **Run (`Caller`) & `DeviceControl`** | **Run-scoped cooperative lease / audio-focus stack** | Separates long-lived *permission* (unit approval) from transient *permit* (whose turn it is to mutate a shared device), bound to `Caller.ended` ([control.ts](../apps/daemon/src/gate/control.ts)). | **Stack + `save`/`restore`, never mutexes** (no deadlocks). Preemption revokes the permit (`NOT_IN_CONTROL`) and emits `false` on `inControl()` rather than killing the worker isolate. |
| **Boundary Attestation & Two-Machine Split** | **Honest TCB boundary** | Reports which MCP servers an agent can still reach directly; recommends running wyco on a separate host/VM from the agent ([README.md](../README.md#recommended-setup-two-machines)). | Refuses security theater: on a shared OS user, wyco sandboxes *units*, not a shell-capable agent. |

---

## Where the Operating-System Analogy Breaks

Comparing wyco to a microkernel is useful up to a point, but three constraints make it fundamentally different from a conventional OS:

1. **The programmer is untrusted, not just the input.**
   A conventional OS assumes the application author is allowed to see the data their program processes, and defends against malicious runtime inputs. In wyco, the LLM writes the unit's code *and* must not learn the user's private data. That is why agents author against schemas only, views are render-checked against synthetic data, runtime errors stay in the Trusted Shell, and direct agent calls to private units suppress failure and timing side channels (`isSecretive` in [calls.ts](../apps/daemon/src/gate/calls.ts)).
2. **User attention is the scarce resource, not CPU or memory.**
   Static "can read" DIFC (over dynamic taint), one-click grouped approvals for dependent units, stack-based device handover, and the split between *acting* and *when to ask* (`asks_when` in [remodel.md](remodel.md#after-the-switch-asks_when-replaces-effect-built)) all optimize for rare, legible prompts. A consent boundary that nags on harmless actions or surprises users mid-run trains them to click through blindly.
3. **Consent covers *meaning*, not just *reachability*.**
   In classic ACL or ocap systems, granting access to an endpoint is enough because the endpoint's contract is assumed stable. Because MCP servers can change tool descriptions, schemas, or tier definitions across restarts, wyco pins capability semantics into content-addressed `Environment`s and pauses dependent units whenever an upstream change widens access or breaks a contract.

---

## Design Decisions Worth Flagging Upfront

A few choices frequently raise questions on first read:

* **Why static "can read" instead of runtime taint tracking?**
  Once JavaScript inside a view or Deno worker reads a private value, wyco cannot track implicit flows (control flow, string formatting, timing) through V8. Treating a unit as carrying the labels of everything it *can* read (plus what its caller can read for per-call runs via `heldBy` in [calls.ts](../apps/daemon/src/gate/calls.ts)) is both sound against implicit flows and lets the approval screen show every question in advance.
* **Why no endorsement (clearing `untrusted`)?**
  Humans cannot reliably audit external text (web pages, emails, news feeds) for hidden prompt injections. Confirming a call authorizes *that single invocation* with its exact shown input; it never marks the upstream source as trusted.
* **Why isn't `egress` part of `asks_when`?**
  `external` (data leaving the machine) and acting (`shape: "action"`, with its `asks_when`) are orthogonal. A read like `finnhub.quote` or `brave.news` changes nothing (`shape: "request"`) while its query input leaves the computer (`labels: ["external"]`). Keeping data-flow labels separate from side effects preserves that distinction.
* **Why async `invoke` + `collect` instead of blocking MCP calls?**
  Human approval can take minutes, while MCP clients time out tool calls in tens of seconds. `wyco.invoke` returns a `request_id` immediately, and `wyco.collect` polls in bounded windows ([apps/mcp-server/src/index.ts](../apps/mcp-server/src/index.ts)), avoiding hung harnesses while keeping pending requests short-lived in memory.
