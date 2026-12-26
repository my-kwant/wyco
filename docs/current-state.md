# wyco as it is now

> Written on 2026-12-26 from the working tree of `handler-shapes` (on top of `3aa50e9`, not yet committed). Line numbers are from that day and will drift.

[design.md](design.md) says what wyco should be. This document says what it is, so that you can look for things to simplify or change.

* **[Part 1](#part-1-what-is-there)** describes the code and passes no judgement.
* **[Part 2](#part-2-what-pulls-against-what)** is opinion: faults, tensions and options.

**Tried** marks something I ran against the built daemon. Everything else comes from reading the code.

---

# Part 1: What is there

## 1. The programs

```mermaid
flowchart LR
    AG[Agent] -->|MCP, stdio| MS[Agent server]
    MS -->|HTTP, agent token| D[Daemon]
    SH[Shell in your browser] <-->|HTTP and events, cookie| D
    V["View (sandboxed iframe)"] <-->|message port| SH
    D <-->|lines of JSON, stdio| P["Program (Deno, no permissions)"]
    D <-->|MCP, stdio| S[Sources]
```

Two things follow from this picture:

* **A view never talks to the daemon.** The shell makes its calls for it, using a session that the view never sees.
* **Everything passes through the daemon's gate.** Views, programs and agents reach a source in no other way.

| Part | Lines | Job |
| --- | --- | --- |
| `apps/daemon` | 8,851 | Rules, storage, building and checking views, running programs, HTTP |
| `apps/web-ui` | 3,570 | The shell: approvals, questions, tiles, history |
| `apps/mcp-server` | 543 | Turns agents' MCP calls into HTTP calls, and starts the daemon if needed |
| `packages/core` | 651 | Shared types, wire frames, the sandbox document, the guide for writing views |
| `packages/sdk` | 685 | For writing sources: `request`, `stream`, `fire` |
| `packages/evals` | 2,000 | Measures how well models write apps |

## 2. The ideas

### What can be reached

| Idea | What it is | Who sets it |
| --- | --- | --- |
| **Source** | An MCP server listed in `wyco.yaml`, running as its own process | You |
| **Capability** | One thing a source can do: shape, labels, effect, schemas, tiers ([core/capability.ts:35](../packages/core/src/capability.ts#L35)) | The source, and your overrides in `wyco.yaml` |
| **Shape** | `request`, `stream` or `fire` | The source |
| **Labels** | `sensitive`, `untrusted`, `external` | The source, or wyco's cautious guess for other MCP servers ([mcp-client.ts:429](../apps/daemon/src/sources/mcp-client.ts#L429)) |
| **Effect** | `none`, `mutating`, `destructive` | Same |
| **Tier** | How much of an output is passed on: a list of fields, or `exists`, `count`, `full` | The source, and your overrides |

A capability is an **action** if it is a `fire`, or a `request` with an effect ([core/capability.ts:91](../packages/core/src/capability.ts#L91)). Actions run once and to their end. Everything else can be cancelled.

### What an agent builds

| Idea | What it is |
| --- | --- |
| **Manifest** | What the app asks for: grants and components ([core/manifest.ts:58](../packages/core/src/manifest.ts#L58)) |
| **Grant** | One capability at one tier, with optional limits: `confirm`, calls per minute, input ([core/manifest.ts:23](../packages/core/src/manifest.ts#L23)) |
| **Component** | A **view** (`view.tsx`, in the browser) or a **program** (`watcher.ts`, in Deno). At most one of each. Lists which of the app's capabilities it may use |
| **Props** | Data an agent gives a view, separately from the code |
| **Draft** | The latest manifest and source, possibly unfinished. Never runs |

### What is installed

| Idea | What it is |
| --- | --- |
| **Revision** | One complete version: manifest, source and built code, with a digest. Never changes ([revisions.ts:66](../apps/daemon/src/apps/revisions.ts#L66)) |
| **Installation** | One installed app: which revision is active, which waits, and what was decided ([revisions.ts:17](../apps/daemon/src/apps/revisions.ts#L17)) |
| **Slot** | The live view of an installation: `active$`, `waiting$`, `component$(name)` ([slots.ts:31](../apps/daemon/src/apps/slots.ts#L31)) |

### What happens while it runs

| Idea | What it is |
| --- | --- |
| **Session** | Permission for one open view or running program to make calls. Ends when that component is replaced or closed ([sessions.ts:24](../apps/daemon/src/apps/sessions.ts#L24)) |
| **Signal** | A value with where it came from: `value`, `sources`, `timestamp` ([core/signal.ts:23](../packages/core/src/signal.ts#L23)) |
| **Request** | A question to you about one call or props update. Expires after 10 minutes ([approvals.ts:14](../apps/daemon/src/gate/approvals.ts#L14)) |
| **Decision record** | One line in the history ([core/consent.ts:87](../packages/core/src/consent.ts#L87)) |
| **Trace** | The part of a record that names the revision, component and the update that gave the access ([core/consent.ts:77](../packages/core/src/consent.ts#L77)) |

### How they fit together

```mermaid
flowchart TD
    Source --> Capability
    Capability -->|named, at a tier| Grant
    Grant --> Manifest
    Component --> Manifest
    Manifest --> Draft
    Draft -->|complete and builds| Revision
    Revision -->|waits, or goes live| Slot
    Slot -->|component in use| Session
    Session --> Call
    Capability -->|labels, effect, tier| Call
    Call --> Signal
    Call --> Record[Decision record]
```

A call depends on two chains, and they are fixed at different times. What the app may use is fixed at approval. What a capability means is read from the source each time the daemon starts. [Tension 1](#t1-what-an-approval-covers) is about that.

## 3. The four paths

### An agent submits an app

1. **Plan.** `planApp` checks the manifest and returns the types the agent may use ([gate.ts:846](../apps/daemon/src/gate/gate.ts#L846)).
2. **Submit.** `SubmissionQueue` type-checks and bundles every planned component ([submissions.ts:66](../apps/daemon/src/apps/submissions.ts#L66)). A view is then opened in a hidden browser with made-up data ([render-check.ts:301](../apps/daemon/src/preview/render-check.ts#L301)). A broken view is refused ([submissions.ts:116](../apps/daemon/src/apps/submissions.ts#L116)).
3. **Save.** The draft is saved. If every component builds, it becomes a revision ([gate.ts:429](../apps/daemon/src/gate/gate.ts#L429)).
4. **Compare.** `diffManifestEscalation` lists what widened since the active revision ([escalation.ts:9](../apps/daemon/src/gate/escalation.ts#L9)). A first install always waits.
5. **Decide.** Nothing widened: it goes live. Otherwise it waits for you, and your answer must carry the digest of what you were shown ([gate.ts:904](../apps/daemon/src/gate/gate.ts#L904)).
6. **Follow.** The slot changes. Programs restart, and open views reload or offer to.

### An app calls a capability

`callAsApp` ([gate.ts:1274](../apps/daemon/src/gate/gate.ts#L1274)) checks, in this order ([gate.ts:1169](../apps/daemon/src/gate/gate.ts#L1169)):

1. The session is still current.
2. The component may use the capability.
3. The capability is connected.
4. The input fits.
5. You have confirmed, if that is needed. Only a view can wait for you.
6. The rate limit.

It records the decision, then runs the call. `run` cuts the value down to the tier and wraps it in a signal ([gate.ts:1316](../apps/daemon/src/gate/gate.ts#L1316)). It is the only place that runs a capability.

### An agent calls a capability itself

`invokeAsAgent` ([gate.ts:1395](../apps/daemon/src/gate/gate.ts#L1395)) uses other rules ([difc.ts:36](../apps/daemon/src/gate/difc.ts#L36)). It may ask before running, hold the result until you release it, or both. The agent gets a request ID and collects the outcome later, once.

### A program sends its view something

A program exports one observable. Each value is checked against `output_schema`, wrapped in a signal, and kept (the last 100) for views that open later ([supervisor.ts:306](../apps/daemon/src/apps/supervisor.ts#L306)).

## 4. Who decides what

| Question | Decided in | Based on |
| --- | --- | --- |
| Which routes may this caller use? | ([auth.ts:98](../apps/daemon/src/http/auth.ts#L98)) | Shell cookie or agent token |
| Does this update need you? | ([escalation.ts:9](../apps/daemon/src/gate/escalation.ts#L9)) | Two manifests, and the tier order |
| Does this app's call need you? | ([difc.ts:77](../apps/daemon/src/gate/difc.ts#L77)) | Labels of all the app's capabilities, the effect, `confirm` |
| Does this agent's call need you? | ([difc.ts:36](../apps/daemon/src/gate/difc.ts#L36)) | Labels, effect, `agent_access` in `wyco.yaml` |
| Do new props need you? | ([gate.ts:349](../apps/daemon/src/gate/gate.ts#L349)) | Whether the app is privileged: anything sensitive, external or with an effect |
| How much of the output is passed on? | ([projector.ts:111](../apps/daemon/src/gate/projector.ts#L111)) | The tier |
| Is the input allowed? | ([gate.ts:1223](../apps/daemon/src/gate/gate.ts#L1223)) | The source's schema, your limits, the app's own limits |
| Is a capability offered to agents as a tool of its own? | ([mcp/index.ts:148](../apps/mcp-server/src/index.ts#L148)) | Labels and effect |

## 5. What is kept

| On disk, in `~/.wyco` | Holds |
| --- | --- |
| `apps/<app>/meta.json`, `view.tsx`, `watcher.ts` | The draft, the props, and a copy of the approved manifest |
| `apps/<app>/installation.json` | Active and waiting revision, decisions |
| `apps/<app>/revisions/<id>/` | Each revision, for ever |
| `audit.jsonl` | The history. Only grows |
| `agent-token`, `shell-token`, `shell-sessions.json`, `secrets.json` | Credentials and keys |

| Only in memory | Limit |
| --- | --- |
| Requests, and results held for release | 50 open, 10 minutes |
| Sessions | 200 views |
| Program output, notifications, results sent to the shell, source errors | 100, 200, 100 and 50 |
| Rate limits | The last minute |

After a restart, programs stay stopped until you start them, and views get new sessions.

## 6. The daemon's files

Sorted into folders on 2026-12-26. No file imports another in a circle. The tests are sorted the same way.

| Folder | Holds | Files | Lines |
| --- | --- | --- | --- |
| `src` | What you run, and what others import | `index` (starts the daemon), `pair`, `secret`, `exports` | 204 |
| `http` | Who is calling, the routes, the shell's page | `app`, `auth`, `context`, `answers`, `app-routes`, `call-routes`, `shell-routes`, `shell-page` | 944 |
| `gate` | The gate and its rules | `gate`, `difc`, `escalation`, `tiers`, `approvals`, `audit`, `ratelimit`, `validator`, `projector` | 2,760 |
| `apps` | Installed apps, their updates and their programs | `storage`, `revisions`, `slots`, `sessions`, `submissions`, `components`, `programs`, `supervisor`, `turns` | 1,630 |
| `sources` | `wyco.yaml`, MCP servers and their keys | `registry`, `mcp-client`, `secrets` | 877 |
| `build` | Types for agents, and compiling what they write | `codegen`, `compiler`, `tailwind` | 1,271 |
| `preview` | Opening a view with made-up data | `render-check`, `render-scripts`, `browser`, `sample` | 1,165 |

`gate.ts` is still the largest by far. Its 1,654 lines do nine jobs: drafts, updates and decisions, slots and sessions, the trace, props, lists for agents, app calls, agent calls, and program output (T9).

## 7. Where the code and design.md differ

| design.md or README says | The code |
| --- | --- |
| §7, M7: `components` is a map from a name to a component. M7 is marked implemented | Still exactly `view` and `watcher` ([core/manifest.ts:65](../packages/core/src/manifest.ts#L65)). Not listed as a follow-up |
| §2: `wyco wrap` and `unwrap`, reading other clients' settings, adjusting tiers from the approval screen | None of it exists, and no milestone has it |
| §3: the shell shows stream states and where values came from | It uses neither |
| §1: every denial is recorded | Not when an agent names an unknown capability or tier, or sends wrong input. **Tried** |
| §4: rules for apps' calls | Doesn't say that a `destructive` call always asks ([difc.ts:85](../apps/daemon/src/gate/difc.ts#L85)) |
| README: the view check "does not block the view" | Since M7 a broken view is refused ([submissions.ts:116](../apps/daemon/src/apps/submissions.ts#L116)) |

---

# Part 2: What pulls against what

## 8. Faults

wyco didn't do what it said in these places. The first three weakened consent, and the fourth let an agent hide an app you approved. **F1 to F4 were fixed on 2026-12-26.** Each was reproduced before and tried again after, and has tests in [consent.test.ts](../apps/daemon/test/gate/consent.test.ts). The smaller ones are still open.

### F1. An app could loosen the input limits you set (fixed)

If `wyco.yaml` and the manifest both limited a capability's input, the two were merged and only the merged version was checked. For `pattern`, `enum` and `const` the app's value replaced yours, and limits the merge didn't know, such as `maxItems`, were dropped. With `pattern: ^/media/` in `wyco.yaml`, an app that asked for `pattern: .*` got `/etc/passwd` through to the source.

**Now** the input is checked against each set of limits by itself ([gate.ts:1223](../apps/daemon/src/gate/gate.ts#L1223)). The merged one is only for the types agents see. The approval screen still says only "Its input is limited" ([Disclosure.tsx:83](../apps/web-ui/src/components/Disclosure.tsx#L83)).

### F2. Labels you set for a whole source were ignored (fixed)

`defaults.labels` in `wyco.yaml` had no effect on tools of other MCP servers, because wyco's own guess came first. `defaults.effect` went the other way: it replaced even what a source declares, so `none` could hide a `destructive` tool.

**Now** wyco keeps what a source declares ([mcp-client.ts:448](../apps/daemon/src/sources/mcp-client.ts#L448)) apart from what it guesses. Your defaults replace the guess. They add to declared labels, and can make a declared effect stricter but not milder ([registry.ts:132](../apps/daemon/src/sources/registry.ts#L132)). An override for one tool is still the last word.

### F3. A wider tier could go live without asking (fixed)

Whether a tier was wider depended on the order of the tiers, and that was the order in which someone had written them. With `full` written first, an update from `count` to `full` went live unasked. So did the `wyco.yaml` example in design.md §2.

**Now** wyco compares what the two tiers show ([tiers.ts:36](../apps/daemon/src/gate/tiers.ts#L36)), and asks unless the old one already showed all of the new one. The order no longer matters for this. A source's stated order is kept, and tiers you add go before the first wider one.

### F4. Two apps could share a folder (fixed)

Characters that don't suit a file name become `_`, so `home/nas` and `home_nas` got the same folder. Once an agent had planned `home/nas`, the approved `home_nas` was missing after a restart. Planning needs no approval.

**Now** a new app's ID may only use letters, digits, `.`, `_` and `-`, and must not lead to another app's folder, whatever the case of its letters ([storage.ts:36](../apps/daemon/src/apps/storage.ts#L36)). Apps that already have another kind of ID keep it.

### Smaller ones

* **Lost capability.** Submitting source for a plan whose capability is no longer connected gives "Internal error" instead of the reason. **Tried.**
* **Last value lost.** A program that finishes right after sending a value can lose it ([compiler.ts:468](../apps/daemon/src/build/compiler.ts#L468)). Seen in 6 of 30 runs under load.
* **Wrong reason.** If the daemon can't be reached, a view is told "This app was updated" ([SandboxedViewHost.tsx:242](../apps/web-ui/src/components/SandboxedViewHost.tsx#L242)).

## 9. Tensions

Ordered by how much they matter for what comes next. "I would" is my suggestion, not a decision.

### T1. What an approval covers

You approve names: this capability, at this tier. What the names mean belongs to the source, and can change later without anyone being asked.

**Tried,** on an approved app:

| The source later says | What happens |
| --- | --- |
| Another capability is now `sensitive` | External calls start asking. Good |
| This capability is now `mutating` | It keeps running without asking |
| Tier `few` now means everything | Everything is passed on |
| Tier `few` no longer exists | The app's calls fail with an internal error |

A source also vouches for itself: any MCP server that sends wyco's metadata counts as trusted to label itself, and the shell doesn't mention it ([mcp-client.ts:416](../apps/daemon/src/sources/mcp-client.ts#L416)).

**Options**
* Save what each capability meant with the revision. If it is wider at the next start, treat it like an update that waits for you.
* Accept it, since you chose the source, and say so in design.md.

**Decided:** the first, and further: the app pauses, and going on starts a new chain of revisions. See [design.md](design.md), M7.5.

### T2. Components have fixed names in some places and free names in others

Revisions, slots and the trace accept any component name. The manifest, sessions, the compiler, the comparison and the supervisor know only `view` and `watcher`: about 100 lines in 14 files. The supervisor allows one program per app ([supervisor.ts:66](../apps/daemon/src/apps/supervisor.ts#L66)).

When this was written, M8 was to add `allowed_state` to every component, and M8.5 to allow several of each. Each feature added before the change would make the change bigger.

**Decided:** the fixed names stay. An application has at most one view and one program, and one that needs more contains other applications, whose parts get longer names such as `nas/view`. See [design.md](design.md), M8.5.

### T3. An app lists its capabilities twice

The app has grants, and each component repeats the names it may use. The tier belongs to the grant, so a view can't have `count` while the program has `full`. A grant that no component uses is accepted, and still counts when wyco decides whether to ask.

**Options**
* Move grants into the components, and work out the app's total from them.
* Keep both, and refuse grants that nothing uses.

**Decided:** neither. The application keeps the grants, and each grant lists the components that use it, at least one. See [design.md](design.md), M7.5.

### T4. Two sets of rules for one action

| | An agent's own call | An app's call |
| --- | --- | --- |
| `mutating` | Asks every time | Doesn't ask, unless its manifest says to |
| `external` | Asks every time | Asks if the app also has something `sensitive` |
| `destructive` | You type the name | One click. You type if the app has both `sensitive` and `untrusted` |
| `sensitive` result | You release it | Stays on this computer |
| Rate limit | None. **Tried:** 500 in a row | If the manifest sets one |

Most of this is right: you approved the app, and its data stays here. Two rows look accidental. `destructive` is weaker for apps, and nothing limits agents. The rate limit on an app is also the app's own choice.

**I would** keep two sets, write the table into design.md §4, and decide those two rows on purpose.

### T5. Two ways of asking you

| | Request | Waiting update |
| --- | --- | --- |
| About | One call or props update | What an app may do from now on |
| Kept | In memory, 10 minutes | On disk, until you decide |
| Tied to what you saw by | The stored input | A digest |
| Code | ([approvals.ts:81](../apps/daemon/src/gate/approvals.ts#L81)) | ([gate.ts:904](../apps/daemon/src/gate/gate.ts#L904)) |

M8 adds questions of both kinds: whether saved data is private, whether to delete it. M10 needs a request that outlives 10 minutes and a restart.

**I would** keep both and make the difference a rule: a question about *one act* is a request, and one about *what is allowed from now on* is durable. One detail to fix: for an app's call, the request status `running` really means "allowed, not used yet" ([approvals.ts:251](../apps/daemon/src/gate/approvals.ts#L251)).

### T6. `lifecycle` answers two questions at once

It says both whether an app is installed and whether its program runs. The gate and the supervisor both write it ([gate.ts:500](../apps/daemon/src/gate/gate.ts#L500)) ([supervisor.ts:205](../apps/daemon/src/apps/supervisor.ts#L205)). Each question already has a better answer: the slot, and `isRunning`. The shell doesn't read it. Planning always reports `planned`, even for an installed app ([gate.ts:893](../apps/daemon/src/gate/gate.ts#L893)).

Similarly, `meta.json` keeps a second copy of the approved manifest that is read only when importing apps from before M7 ([revisions.ts:313](../apps/daemon/src/apps/revisions.ts#L313)).

**I would** remove both, and tell agents `installed`, `waiting` and `running` separately.

### T7. The tier rule is written three times

Once for values ([projector.ts:111](../apps/daemon/src/gate/projector.ts#L111)), once for types ([projector.ts:232](../apps/daemon/src/gate/projector.ts#L232)), once for the approval screen ([describe.ts:34](../apps/web-ui/src/describe.ts#L34)). The first two disagree on less common shapes. **Tried:**

| Output | Value passed on | Type the agent sees |
| --- | --- | --- |
| A list that may be null | The chosen fields | An empty object |
| An object or null | The chosen fields | An empty object |
| An object that is null | Left out | Required |
| A list of lists | A list of empty objects | The chosen fields |

Nothing leaks: the value is what counts, and it never holds more than the tier. But an agent can't write a working view for these. Other MCP servers are the likeliest to have such outputs. What a source returns is also never checked against the schema it gave, so a view can get something else than its types say. **Tried.**

**I would** put one version in `packages/core`, with one set of examples that all three must pass.

### T8. The daemon and the shell share no types

The shell retypes about ten of the daemon's answers by hand ([api.ts:40](../apps/web-ui/src/api.ts#L40)). The largest, the list of apps, has no type in the daemon either ([http/app-routes.ts:49](../apps/daemon/src/http/app-routes.ts#L49)). A renamed field would compile and fail in the browser.

One link is hidden: the daemon writes the reasons for asking as English sentences ([escalation.ts:22](../apps/daemon/src/gate/escalation.ts#L22)), and the shell filters them by their wording ([Questions.tsx:151](../apps/web-ui/src/components/Questions.tsx#L151)).

**I would** make reasons into data, such as `{ kind: "wider_tier", capability, from, to }`, and let the shell word them. Then move the answer types to a place both can import.

### T9. `gate.ts` is where everything meets

It is more a matter of size than of tangle. The rules already sit in small files that know nothing of the gate. What is left in `gate.ts` falls into three parts that share little:

| Part | Holds |
| --- | --- |
| Apps | Drafts, updates, decisions, slots, props |
| Calls | Sessions, app calls, agent calls, confirmations |
| History | The trace, past updates, where access came from |

The gate also works without a store, through separate branches that invent an installation ([gate.ts:468](../apps/daemon/src/gate/gate.ts#L468)). The real daemon always has a store, so only tests use them.

The files are in folders now, and `index.ts` only starts the daemon. **I would** split the gate next, along the table above.

### T10. Two ways of announcing a change

`slots$` and `programChanges$` are observables. Props, results, requests, notifications and program output are sets of callbacks. `/events/sse` joins six of them by hand ([http/shell-routes.ts:49](../apps/daemon/src/http/shell-routes.ts#L49)).

**I would** use observables for all of them. It fits the direction you chose for slots and for calls.

### T11. The history can't say "the user"

An actor is `agent` or `app` ([core/consent.ts:62](../packages/core/src/consent.ts#L62)). When you approve an app, the record says the app did it ([gate.ts:911](../apps/daemon/src/gate/gate.ts#L911)). When you change props in the shell, it says an agent did ([gate.ts:726](../apps/daemon/src/gate/gate.ts#L726)). M7 is meant to answer who allowed what.

**I would** add `user`, and `policy` for updates that went live without asking. Old records stay valid.

### T12. Three default tiers

| Where the tier is left out | You get |
| --- | --- |
| A manifest | `full` ([core/manifest.ts:26](../packages/core/src/manifest.ts#L26)) |
| An agent's own call | The first one listed ([gate.ts:1413](../apps/daemon/src/gate/gate.ts#L1413)) |
| The shell's page of sources | The last one listed ([Pages.tsx:16](../apps/web-ui/src/components/Pages.tsx#L16)) |

A manifest that says nothing asks for the most.

**I would** refuse a missing tier when there is more than one to choose from.

### T13. One thing with several names, one name for several things

| Thing | Called |
| --- | --- |
| The background part of an app | watcher, program, worker, background |
| A new version | revision, update, version |
| Where capabilities come from | source, server |

| Name | Means |
| --- | --- |
| `session_id` | A component's permission to make calls. Also a label that agents choose for themselves ([http/call-routes.ts:10](../apps/daemon/src/http/call-routes.ts#L10)) |
| `sources` | MCP servers, an app's source code, and where a signal came from |
| `awaiting_approval` | An update that waits, and a call that waits |

**I would** settle on *program*, *revision* and *source*, and rename the agent's `session_id` to `agent_label`. `watcher` is also a key in manifests, so it goes with T2.

### T14. Errors come in four forms

`{status, code, message}` from the gate, `{code, error}` and `{error}` from routes, and `{ok: false, diagnostics}` from building. The shell often shows the raw answer because it doesn't know which one it has.

How much is told also differs: a stream passes on the source's own error text to the app, and a single call doesn't ([supervisor.ts:375](../apps/daemon/src/apps/supervisor.ts#L375)).

**I would** use one form for all routes, with T8.

## 10. Things nothing uses

One is left: **status frames** ([compiler.ts:190](../apps/daemon/src/build/compiler.ts#L190)) ([compiler.ts:268](../apps/daemon/src/build/compiler.ts#L268)). The daemon and the shell send them, and both runtimes ignore them, so a view can't tell that it is waiting for you. A view that could show "waiting for you" would be better than one that seems stuck, so I would connect them rather than remove them.

The rest of this list was removed on 2026-12-26: `seq` on signals, `StreamStatus`, `WycoError`, four helpers that only their own tests used, `signals` on a call's result, the outcome `modified`, the lifecycle `draft`, `outputTypeName`, `POST /apps/:id/props` and `packages/shared`.

Also worth knowing: the evals judge code with their own type-checker and hand-written types ([evals/typecheck.ts:33](../packages/evals/src/typecheck.ts#L33)). Only the comparison of view libraries uses the daemon's. A model can pass an eval with code the daemon would refuse.

## 11. What the next milestones will press on

| Milestone | Needs | Meets |
| --- | --- | --- |
| **M8** Private state | A new kind of access for each component | T2, T3 |
| | To remember the labels of every source, past ones too | T1 |
| | New durable questions, and to say who decided | T5, T11 |
| | Somewhere to live that isn't `gate.ts` | T9 |
| **M8.5** Combined applications | Several views and programs under one approval | T2 |
| **M9** Saved copies | Several running programs for one component | T2: programs are found by app only |
| **M10** Send to agent | Requests that outlive a restart | T5 |

## 12. An order that would work

The first four are now planned as M7.5 in [design.md](design.md).

1. ~~**F1 to F4.** Small, and each one is a promise wyco makes today.~~ Done. The smaller faults in §8 are left.
2. ~~**T9, moving files only.** Everything after it is easier to review.~~ Done. Splitting `gate.ts` is left.
3. **T3.** One list of access. T2 needs no change of its own any more.
4. **T1.** It shapes what M8 has to store.
5. **T11 and T12.** Small, whenever convenient.
6. **M8.**

T5 needs only a decision. The rest can wait until something touches them.

### Questions only you can answer

1. ~~Should a source that changes what a capability means need your approval again? (T1)~~ Yes, and the app waits until you decide.
2. ~~Should different parts of an app be able to have different tiers? (T3)~~ Not within one app. In a combined one, each inner app has its own grants.
3. Should a `destructive` call from an app be typed, as it is for an agent? (T4)
4. Should agents have a rate limit? (T4)
5. Is `wyco wrap` still part of the plan? (§7)
