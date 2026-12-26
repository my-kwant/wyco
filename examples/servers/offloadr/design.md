# offloadr — local delegation for coding agents

**Proposed v1 design.** The [server scaffold](../src/offloadr.ts) defines the first Project, Task and AcceptanceCriteria schemas. This document describes the intended service and its wyco interface. The examples are contracts to implement.

## Thesis

A driver LLM should be able to leave a project with a local team, disconnect, and come back to a short list of decisions. It defines the outcome, architecture, boundaries and evidence of success. Local models implement, test, review and repair bounded changes. Any MCP client can inspect progress and resolve decisions. A wyco application is an optional dashboard for that same work.

The measure of success is **accepted work per driver intervention**. Track regressions, rejected integrations, elapsed time and local inference cost alongside that number. A busy GPU and an empty queue tell us little about correctness.

A typical handoff takes three calls. The driver discovers available profiles, creates a project against an operator-approved repository, then submits a dependency graph. It can later ask for decisions since its last cursor. The driver never has to assign a physical worker, poll each attempt or relay findings between models.

## Product boundary

Ship offloadr as a standalone MCP server with its own executable, dependencies, configuration, tests and release cycle. The existing SDK scaffold is a prototype. Move the domain schemas into the standalone package when implementing it. Keep the wyco example limited to configuration, a sample application and integration tests. The same published binary must work in both setups.

* **Direct use.** A driver launches `offloadr mcp` over stdio. It can plan, delegate, inspect evidence and resolve findings without installing wyco. The local operator can authorize integration independently.
* **Through wyco.** Register that executable in `wyco.yaml`. Wyco discovers ordinary tools, adds disclosure and access policy, generates types and hosts the application. No custom transport or offloadr-specific UI code in wyco is required.
* **Together.** A driver can connect directly while a wyco dashboard observes the same coordinator. Show direct access as outside wyco's consent boundary. To govern the driver through wyco too, remove its direct entry and configure the appropriate driver tools through wyco.

Keep three configurations distinct. `offloadr.yaml` owns execution policy. An MCP client's launch entry selects a connection. The optional `wyco.yaml` overlay governs calls passing through wyco. A dashboard manifest grants its components a subset of the available capabilities.

## Ownership and lifetime

| Actor | Owns |
| --- | --- |
| Operator | Registered repositories and base refs, runnable checks, provider credentials, model parameters, compute limits and integration policy |
| Driver | Project goals, architectural decisions, scope definitions, initial tasks, acceptance criteria and resolution of ambiguous trade-offs |
| Coordinator | Durable queue, dependency graph, reservations, workspaces, verification, evidence, decision routing and event history |
| Local worker | One bounded attempt with a role, a context package and a structured result |
| User | Approval of changes to authority and application of reviewed patches to the target branch |
| wyco view | Live projections and governed controls. Closing the view has no scheduling effect. |

Run one long-lived coordinator per shared compute pool. A lightweight TypeScript adapter uses the standard MCP SDK and connects to the coordinator locally. Reserve stdout for protocol messages and send diagnostics to stderr. Multiple stdio clients share the same queue and capacity ledger. A second connection cannot create a second scheduler for the same hardware. The coordinator persists records and events transactionally, stores patches and logs by reference and talks to local OpenAI-compatible endpoints. The view never receives provider credentials or direct filesystem access.

## Core abstractions

* **Project** binds a goal to a registered repository, pinned base commit, project integration branch, versioned scope map and decision history. The operator resolves the repository handle. A driver cannot supply an arbitrary host path.
* **Scope** names a responsibility and its repository-relative paths. Read access supplies context. Write access bounds the proposed patch. Expand paths against the pinned tree and check newly created paths too. Two names can cover the same file. Optional shared resources such as a generated contract or test database participate in the same conflict checks.
* **Task** describes one reviewable outcome. Its immutable specification includes name, description, dependencies, affected scopes, acceptance criteria, test cases and a workflow. Progress lives separately. Changing the specification creates a new revision and invalidates evidence for the old one.
* **Criterion** has a stable ID, a statement and observable test cases. A case names an input or setup, expected result and, where possible, an operator-registered check. Human judgement is explicit. A model cannot silently turn a failed requirement into an optional one.
* **Profile** names a role and its model settings, context budget and permitted tools. A **workflow** orders profiles and defines transitions. A **worker** is a leased execution slot. One model can serve several profiles.
* **Attempt** records one stage execution against a task revision, base and candidate digest. Preserve profile and sampling settings, token allocation and actual usage, timings, changed paths, exit status and evidence references. Retries append attempts.
* **Finding** describes a failed criterion, scope collision or missing decision with affected tasks, evidence and suggested resolutions. A **decision** records who chose what, why and which task revisions it affects. Follow-up tasks link back to the finding.

### Example driver handoff

The initial scaffold's string scopes become named definitions. Keep `affectedScopes` on tasks and add explicit modes. Attach test cases directly to their criteria. The coordinator resolves the submitted local keys to durable IDs in one transaction.

```json
{
  "project": {
    "name": "Application revisions",
    "description": "Keep the active application usable while an update is being verified.",
    "repository": "wyco",
    "scopes": {
      "contracts": { "paths": ["packages/core/src/**"] },
      "compiler": { "paths": ["apps/daemon/src/index.ts", "apps/daemon/src/build/compiler.ts", "apps/daemon/test/compiler*.ts"] }
    }
  },
  "tasks": [
    {
      "key": "isolate",
      "name": "Isolate candidate compilation",
      "description": "Build candidate bundles separately from the active bundle cache.",
      "affectedScopes": { "read": ["contracts"], "write": ["compiler"] },
      "dependsOn": [],
      "workflow": "coding",
      "acceptanceCriteria": [
        {
          "id": "AC1",
          "criteria": "Failure leaves the active bundle unchanged.",
          "testCases": [
            {
              "given": "An active bundle and a candidate with an invalid view",
              "expected": "Compilation fails and the active digest stays identical",
              "check": "daemon.compiler"
            }
          ]
        }
      ]
    }
  ]
}
```

Reject unknown scopes, cyclic dependencies, unavailable workflows, absent criteria and unauthorized checks before enqueuing anything. The example assumes the operator registered the daemon.compiler check. If a required edit falls outside the writable scope, the worker must raise a finding. This is a useful test of the delegation contract.

## Autonomous handoffs

**Round robin answers who gets the next slot. The workflow answers what work is needed next.** Use both. A blind rotation through models would spend review capacity on incomplete patches and could repeat the same failed repair indefinitely.

| Stage | What the coordinator does next |
| --- | --- |
| Ready | When dependencies are integrated, prepare a fresh workspace from the project head and enqueue implementation. |
| Implement | Save a patch and criterion mapping. Validate changed paths. A worker may instead return a concrete blocker. |
| Verify | Run registered checks in isolation against the exact patch. Record command identity, exit status and evidence for each criterion. Deterministic checks need no model slot. |
| Review | Give a fresh reviewer the original task, patch and evidence. Ask for criterion verdicts and unresolved findings. Exclude the implementer's self-assessment from the verdict. |
| Repair | Return actionable findings to an implementation profile, then verify and review the new digest. Preserve the original criteria. |
| Integrate | Serialize updates to the project branch. If the base moved, rebuild and revalidate the combined result. Mark accepted only after successful integration. Unblock dependants immediately. |
| Needs decision | Release compute. Surface one consolidated request with options, affected tasks and a recommended action. Other independent work continues. |

The default policy permits automatic integration **only into the isolated project branch** when every required check passes, all criteria have evidence, review passes and no blocking findings remain. A manual criterion waits for a decision. A fresh reviewer using the same weights provides another assessment, with correlated failure modes. Never count it as independent test evidence. Applying the resulting branch to the user's checkout is a separate user-authorized action.

Bound repair by attempts, elapsed time and token budget. Repeated identical failures escalate early. A worker may propose a follow-up. The coordinator can enqueue it automatically only within the original scope, inherited checks and remaining project budget. Limit automatic follow-ups to one level. Required fixes block the parent until verified together. Optional improvements enter the backlog and leave a satisfied parent complete. Never let a child depend on the acceptance of a parent it blocks.

## Scope collisions and resolution

Compare canonical paths and shared resources across all projects on the same repository. Lock acquisition and slot reservation happen together at dispatch. Keep logical ownership of pending patches separate from short-lived worker leases.

| Situation | Default action |
| --- | --- |
| Two readers | Run concurrently. |
| Read overlaps a write | Read a pinned snapshot. Record the read set and revalidate if it changes before integration. |
| Two writes overlap | Flag both tasks in the UI, serialize the overlapping work and continue dispatching elsewhere. A predictable queue wait needs no driver decision. |
| Patch touches an undeclared path | Quarantine the patch. Route to scope review. A reviewer can suggest a narrower fix or request an explicit scope amendment. |
| Combined patches conflict or break a shared contract | Freeze integration of affected changes. Open one collision finding against both candidate digests and the common base. |

The collision reviewer can **order** compatible tasks, **split** unrelated edits into a bounded follow-up, or **request a decision** when intent differs. Only the driver can change architecture or requirements, within operator policy. A reviewer cannot widen access, waive a check or declare success by discarding a required change.

For example, two tasks add fields to the same manifest schema. The scheduler runs the first, refreshes the second and retests. If both require the same field with incompatible meanings, the driver gets one question about the contract. Its answer becomes a recorded decision and a revised task or shared prerequisite. Supersede obsolete patches, rerun affected checks and resume the queue automatically. If the integrated change already satisfies both tasks, verify both sets of criteria against that head and complete both without generating another patch.

## Model and scheduler configuration

Operator-owned `offloadr.yaml`. The 248,000-token aggregate comes from the target rig. The model identifier, sampling values, slot count, budgets and endpoint below are illustrative. Replace them with the installed model's tested settings. In particular, do not infer a recommended temperature, top-k or top-p from the model name.

```yaml
providers:
  local:
    type: openai_compatible
    endpoint: http://127.0.0.1:8080/v1
    pool: rig
pools:
  rig:
    allocation: dynamic
    totalContext: 248000
    reserve: 16000
    maxParallel: 4
models:
  qwen4-a3b:
    provider: local
    model: qwen4-a3b
    maxContext: 96000
    sampling:
      temperature: 0.6
      top_k: 20
      top_p: 0.95
profiles:
  implement:
    model: qwen4-a3b
    context: { minimum: 48000, preferred: 80000, output: 8192 }
    tools: scoped_edit
  test:
    model: qwen4-a3b
    context: { minimum: 24000, preferred: 32000, output: 4096 }
    tools: scoped_tests
  review:
    model: qwen4-a3b
    context: { minimum: 32000, preferred: 48000, output: 4096 }
    tools: read_only
workflows:
  coding:
    implement: implement
    testAuthor: test
    review: review
    repair: implement
    maxRepairs: 2
    maxFollowUps: 2
scheduler:
  rotation: [implement, test, review]
  maxBypasses: 3
```

Resolve model defaults, then explicit operator profile overrides. Tasks select a workflow and may request bounded context preferences. They cannot change sampling, endpoints, tool permissions or checks. Pin the resolved configuration per attempt. Expose the effective settings and model build in local history, redacting credentials. Validate provider support for sampling fields at startup, especially backend-specific extensions such as `top_k`. Mark an incompatible profile unavailable and explain why. Never silently drop a configured field.

The test-author profile runs only when a task calls for new tests, before verification. Existing checks are protected. The coordinator runs them independently of model-authored tests. A review profile may also classify collisions without write tools.

### Admission and fairness

1. Build ready queues by profile. Rotate through profiles, then projects within each profile, oldest eligible task first. Advance the cursor after each dispatch. Skip empty queues, blocked scopes and unavailable models. If only one profile has work, it may fill all slots. If equivalent workers are idle, rotate among them.
2. Compute the minimum viable reservation from the system prompt, task, scoped files, tool schemas, history, output allowance and safety margin using the backend tokenizer or a conservative estimate. Output is included in the reservation. Remove optional context first. Never truncate criteria, required interfaces or safety instructions.
3. Admit a task only when its reservation fits the model limit, free pool budget and an available backend slot. Prefer the requested size. Shrink toward the larger of profile minimum and computed minimum when necessary. If it can never fit, request decomposition. If it just cannot fit now, backfill with smaller tasks.
4. After three capacity bypasses reserve the next suitable capacity for the waiting task. Do not idle a pool for a dependency or scope block. Persist queue order and cursors across restarts. Limit CPU-intensive check processes separately.
5. Release model capacity on stage completion, cancellation or confirmed worker death. During a long tool loop, acquire extra capacity before expanding context or checkpoint and requeue. Reconcile provider activity after a crash before reusing reservations. Reject late results from expired leases.

For a dynamic pool, the sum of active reservations plus the operator reserve must stay within total context. Count all clients and model aliases sharing that pool once. With fixed slots configure explicit slot sizes and admit only tasks that fit an individual slot. Free tokens in separate slots cannot be combined. Shared use outside offloadr requires backend occupancy reporting or a dedicated partition.

| Concurrent stage | Reserved tokens |
| --- | ---: |
| Implement storage | 80,000 |
| Implement dashboard | 64,000 |
| Author tests | 32,000 |
| Review a completed patch | 48,000 |
| **Active** | **224,000** |
| Operator reserve | 16,000 |
| **Unallocated** | **8,000** |

All four slots are occupied. When review finishes, 56,000 tokens and one slot become available. A 64,000-token preference may run at 56,000 if its actual minimum fits. Benchmark throughput and acceptance at one, two and four slots before choosing the production limit.

## Standalone MCP contract

Expose the following local tool names through `tools/list` and `tools/call`. Publish input and output schemas, structured results with a JSON text fallback and accurate read-only, destructive and open-world annotations. Return durable receipts immediately for long-running work. The service enforces permissions even if a client ignores annotations. No tool requires wyco metadata, a view session or a custom streaming method.

| Capability | Shape / effect | Inputs → result |
| --- | --- | --- |
| `profiles.list` | request / none | Available workflows, roles, model aliases, supported budgets and availability |
| `capacity.get` | request / none | Pool → slots, reserved and used tokens, queue pressure and wait reasons |
| `projects.create` | request / mutating | Repository handle, goals and scopes → project ID, revision and pinned base |
| `projects.list`, `projects.get` | request / none | Filter or ID → definitions, head, progress counts and event cursor |
| `tasks.submit` | request / mutating | Project revision and task batch → IDs, dependency order and predicted overlaps |
| `tasks.list`, `tasks.get` | request / none | Project filter or task ID → status, criteria, attempts and blockers |
| `projects.events` | request / none | Project, after cursor and limit → ordered status events, next cursor and hasMore |
| `attempts.result` | request / none | Attempt ID and authorized detail level → verdicts, check evidence or patch |
| `decisions.list` | request / none | Project and cursor → unresolved questions and affected task revisions |
| `decisions.resolve` | request / mutating | Finding revision, chosen option and rationale → recorded decision and resumed or new tasks |
| `tasks.control` | request / mutating | Task revision and pause, resume, retry or cancel → acknowledged state |
| `changes.apply` | request / mutating | Reviewed head and expected target commit → user-confirmed application receipt |

All mutations take an idempotency key. Replay of the same payload returns its receipt. Reject a reused key with different input and stale revision preconditions. Events carry project ID, monotonic sequence, type, subject ID and revision. Fetch a snapshot and fetch event pages after its cursor. Deduplicate replayed events. If history expired, require a new snapshot. Progress counts accepted tasks separately from running attempts, follow-ups and work awaiting decisions.

**Disclosure.** Return minimal progress with opaque IDs, counts and reason codes. Keep free text, logs, patches and prompts out of progress events. Separate summary, evidence and diff responses by service-side permissions. The driver receives compact findings by default. For target updates, `changes.apply` creates a pending request unless an operator has authorized that exact head and target through a trusted local control such as `offloadr approve <request-id>`. An MCP argument claiming confirmation is insufficient.

## Demonstration — integrate through configuration alone

First verify direct use with a client whose configuration accepts this launch format. The command and roles are proposed interfaces. Both examples assume the executable is installed on PATH and resolves the same operator-managed coordinator.

```json
{
  "mcpServers": {
    "offloadr": { "command": "offloadr", "args": ["mcp"] }
  }
}
```

Then add this source to [the example wyco configuration](../wyco.yaml). Start with a monitor-only connection. The coordinator scopes its credential to these four tools. The launch option restricts discovery further and cannot grant permissions by itself.

```yaml
servers:
  offloadr:
    command: ["offloadr", "mcp", "--role", "monitor"]
    overrides:
      projects.list: { effect: none, labels: [sensitive, untrusted], agent_access: deny }
      projects.get: { effect: none, labels: [sensitive, untrusted], agent_access: deny }
      projects.events: { effect: none, labels: [sensitive, untrusted], agent_access: deny }
      capacity.get: { effect: none, labels: [sensitive, untrusted], agent_access: deny }
```

Wyco prefixes tool names with the server ID, so a view requests `offloadr.projects.events`. Explicit labels matter because ordinary read-only annotations do not identify sensitive results. The overlay denies direct agent reads through wyco while permitting approved application access. To add review controls later, provision an appropriately scoped connection and classify each added tool before granting it to a view.

**Live updates.** The current wyco adapter discovers ordinary tools as requests. Read a project snapshot, then poll `projects.events` from its cursor every two seconds while visible. Drain additional pages immediately, deduplicate by sequence and slow down when idle or rate limited. Allow one outstanding poll per project. Stop on unmount. On reconnect resume from the last applied cursor or refresh the snapshot if it expired. Sample capacity separately. The dashboard can use RxJS for this loop without a server-side `wyco/stream.*` implementation.

**One service, several views.** The project board shows dependency progress and blocked scopes. A capacity view distinguishes actual token use from reservations and explains idle slots. A decision inbox groups related collisions, shows the affected criteria and offers permitted resolutions. The attempt inspector links every verdict to a patch and check result. A read-only dashboard needs only list, get and events grants. Grant resolution and integration separately. Generate views against synthetic fixtures for a full pool, a blocked task and a failed check.

## Execution boundary and recovery

Use isolated worktrees for patch separation and a restricted runner for actual containment. Enforce canonical path access at the filesystem boundary, including symlinks and generated files. Deny ambient credentials, host control sockets, arbitrary shell commands and outbound networking by default. Treat builds and tests as untrusted code. The operator defines runnable checks, timeouts and resource limits. Workers cannot modify verification policy or their own grants.

Persist queue transitions with their events. On restart reconcile workspaces, commits and live leases before retrying. A disconnected driver, closed view or restarted adapter leaves the project running. Cancellation stops new work, terminates the runner and preserves evidence. Serialize target updates and check the expected commit again immediately before applying. A changed checkout requires renewed review. Never overwrite user edits.

## Delivery and verification

| Stage | Acceptance gate |
| --- | --- |
| 1. Durable vertical slice | One project, one worker and one check with wyco absent. Disconnect MCP mid-task, reconnect and recover a complete timeline without duplicate execution. |
| 1b. Configuration-only demo | Connect wyco to the unchanged binary. Show the direct driver’s project progressing, reconnect without losing events and verify the monitor cannot mutate tasks. |
| 2. Autonomous handoffs | A failed check triggers a bounded repair and fresh review. An unresolved architectural conflict reaches the driver once. A resolved collision either completes both tasks with evidence or schedules a linked prerequisite. |
| 3. Parallel scheduling | Replay the 248k example. Exercise fixed slots, aliases, cancellation, worker loss and two clients. Prove no double allocation, conflicting writes or starvation of a feasible large task. |
| 4. Integration and disclosure | Reject stale approvals and undeclared writes. Verify combined patches on the new head. Check that a distinctive private fixture never appears in status streams or unauthorized results. |

**Later possibilities** include measured profile tuning, weighted rotation, multiple hosts and synthetic regression suites for generated dashboards. **Open decisions** include the actual backend slot mode and sampling preset, the isolation runtime, evidence retention and which projects require manual review of every integration. Keep these operator choices outside the task schema.
