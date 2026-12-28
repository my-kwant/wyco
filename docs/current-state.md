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
| `apps/web-ui` | 4,234 | The shell: approvals, questions, tiles, history |
| `apps/mcp-server` | 543 | Turns agents' MCP calls into HTTP calls, and starts the daemon if needed |
| `packages/core` | 759 | Shared types, wire frames, the sandbox document, the guide for writing views |
| `packages/sdk` | 685 | For writing sources: `request`, `stream`, `fire` |
| `packages/evals` | 2,000 | Measures how well models write apps |

## 2. The ideas

### What can be reached

| Idea | What it is | Who sets it |
| --- | --- | --- |
| **Source** | An MCP server listed in `wyco.yaml`, running as its own process | You |
| **Capability** | One thing a source can do: shape, labels, effect, schemas, tiers ([core/capability.ts:35](../packages/core/src/capability.ts#L35)) | The source, and your overrides in `wyco.yaml` |
| **Shape** | `request`, `stream` or `fire` | The source |
| **Labels** | `sensitive`, `untrusted`, `external` | The source, or wyco's cautious guess for other MCP servers ([mcp-client.ts:500](../apps/daemon/src/sources/mcp-client.ts#L500)). `private` in `wyco.yaml` answers for a whole source whether it is `sensitive` |
| **Effect** | `none`, `mutating`, `destructive` | Same |
| **Tier** | How much of an output is passed on: a list of fields, or `exists`, `count`, `full` | The source, and your overrides |

A capability is an **action** if it is a `fire`, or a `request` with an effect ([core/capability.ts:91](../packages/core/src/capability.ts#L91)). Actions run once and to their end. Everything else can be cancelled.

### What an agent builds

| Idea | What it is |
| --- | --- |
| **Manifest** | What the app asks for: grants and components ([core/manifest.ts:67](../packages/core/src/manifest.ts#L67)) |
| **Grant** | One capability at one tier, and the components that may use it (`used_by`). Optional limits: `confirm`, calls per minute, input ([core/manifest.ts:27](../packages/core/src/manifest.ts#L27)) |
| **Component** | A **view** (`view.tsx`, in the browser) or a **program** (`watcher.ts`, in Deno). At most one of each |
| **Props** | Data an agent gives a view, separately from the code |
| **Draft** | The latest manifest and source, possibly unfinished. Never runs |

### What is installed

| Idea | What it is |
| --- | --- |
| **Revision** | One complete version: manifest, source and built code, with a digest. Never changes ([revisions.ts:90](../apps/daemon/src/apps/revisions.ts#L90)) |
| **Environment** | What one component of a revision could use when it was saved, and what each capability meant: labels, effect, the fields its tier passes on, limits, and what its calls ask and why ([environments.ts:91](../apps/daemon/src/gate/environments.ts#L91)). Apps can share one. Builds, the approval screen and calls go by it |
| **Installation** | One installed app: which revision is active, which waits, and what was decided ([revisions.ts:32](../apps/daemon/src/apps/revisions.ts#L32)) |
| **Slot** | The live view of an installation: `active$`, `waiting$`, `component$(name)` ([slots.ts:43](../apps/daemon/src/apps/slots.ts#L43)) |

### What happens while it runs

| Idea | What it is |
| --- | --- |
| **Session** | Permission for one open view or running program to make calls. Ends when that component is replaced or closed, when its app is paused, or when an update changes what you are asked before its calls ([sessions.ts:29](../apps/daemon/src/apps/sessions.ts#L29)) |
| **Pause** | What wyco does with an app while one of its sources is stricter than you approved, or no longer offers what it uses. Worked out live, never saved ([escalation.ts:73](../apps/daemon/src/gate/escalation.ts#L73)) |
| **Signal** | A value with where it came from: `value`, `sources`, `timestamp` ([core/signal.ts:23](../packages/core/src/signal.ts#L23)) |
| **Request** | A question to you about one call or props update. Expires after 10 minutes ([approvals.ts:14](../apps/daemon/src/gate/approvals.ts#L14)) |
| **Decision record** | One line in the history ([core/consent.ts:103](../packages/core/src/consent.ts#L103)) |
| **Trace** | The part of a record that names the revision, component and the update that gave the access ([core/consent.ts:93](../packages/core/src/consent.ts#L93)) |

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

A call depends on two chains, and they are fixed at different times. What the app may use is fixed at approval. What a capability means is fixed then too, and saved. A source can't take anything away from it later, and one that adds to it pauses the app. [Tension 1](#t1-what-an-approval-covers) is about that.

## 3. The four paths

### An agent submits an app

1. **Plan.** `planApp` checks the manifest and returns the types the agent may use ([gate.ts:1007](../apps/daemon/src/gate/gate.ts#L1007)).
2. **Submit.** `SubmissionQueue` type-checks and bundles every planned component ([submissions.ts:63](../apps/daemon/src/apps/submissions.ts#L63)). A view is then opened in a hidden browser with made-up data ([render-check.ts:300](../apps/daemon/src/preview/render-check.ts#L300)). A broken view is refused ([submissions.ts:119](../apps/daemon/src/apps/submissions.ts#L119)).
3. **Save.** The draft is saved. If every component builds, it becomes a revision ([gate.ts:574](../apps/daemon/src/gate/gate.ts#L574)).
4. **Compare.** `diffManifestEscalation` lists what widened since the active revision, and what its sources mean differently since ([escalation.ts:85](../apps/daemon/src/gate/escalation.ts#L85)). A first install always waits.
5. **Decide.** Nothing widened: it goes live. Otherwise it waits for you, and your answer must carry the digest of what you were shown ([gate.ts:1052](../apps/daemon/src/gate/gate.ts#L1052)).
6. **Follow.** The slot changes. Programs restart, and open views reload or offer to.

### An app calls a capability

`callAsApp` ([gate.ts:1424](../apps/daemon/src/gate/gate.ts#L1424)) checks, in this order ([gate.ts:1320](../apps/daemon/src/gate/gate.ts#L1320)):

1. The session is still current. While the app is paused, none is.
2. The component may use the capability.
3. The capability is connected.
4. The input fits what you approved, and what the source accepts now.
5. You have confirmed, if that is needed. Only a view can wait for you.
6. The rate limit.

It records the decision, then runs the call. `run` cuts the value down to the tier and wraps it in a signal ([gate.ts:1466](../apps/daemon/src/gate/gate.ts#L1466)). It is the only place that runs a capability.

### An agent calls a capability itself

`invokeAsAgent` ([gate.ts:1537](../apps/daemon/src/gate/gate.ts#L1537)) uses other rules ([difc.ts:34](../apps/daemon/src/gate/difc.ts#L34)). It may ask before running, hold the result until you release it, or both. The agent gets a request ID and collects the outcome later, once.

### A program sends its view something

A program exports one observable. Each value is checked against `output_schema`, wrapped in a signal, and kept (the last 100) for views that open later ([supervisor.ts:309](../apps/daemon/src/apps/supervisor.ts#L309)).

## 4. Who decides what

| Question | Decided in | Based on |
| --- | --- | --- |
| Which routes may this caller use? | ([auth.ts:115](../apps/daemon/src/http/auth.ts#L115)) | Shell cookie or agent token |
| Does this update need you? | ([escalation.ts:85](../apps/daemon/src/gate/escalation.ts#L85)) | Two manifests, and the saved environments of both |
| Does this app's call need you? | ([difc.ts:80](../apps/daemon/src/gate/difc.ts#L80)) | Labels of all the app's capabilities, the effect, `confirm`. The approved ones ([access.ts:51](../apps/daemon/src/gate/access.ts#L51)) |
| Does this agent's call need you? | ([difc.ts:34](../apps/daemon/src/gate/difc.ts#L34)) | Labels, effect, `agent_access` in `wyco.yaml` |
| Do new props need you? | ([gate.ts:522](../apps/daemon/src/gate/gate.ts#L522)) | Whether the app is privileged: anything sensitive, external or with an effect |
| How much of the output is passed on? | ([projector.ts:111](../apps/daemon/src/gate/projector.ts#L111)) | The tier, as it was approved |
| Is the input allowed? | ([gate.ts:1378](../apps/daemon/src/gate/gate.ts#L1378)) | The approved schema, your limits, the app's own limits, and the source's schema now |
| Is a capability offered to agents as a tool of its own? | ([mcp/index.ts:151](../apps/mcp-server/src/index.ts#L151)) | Labels and effect |

## 5. What is kept

| On disk, in `~/.wyco` | Holds |
| --- | --- |
| `apps/<app>/meta.json`, `view.tsx`, `watcher.ts` | The draft, the props, and a copy of the approved manifest |
| `apps/<app>/installation.json` | Active and waiting revision, decisions. With each update that went live, which update gave each component its access |
| `apps/<app>/revisions/<id>/` | Each revision and who sent it, for ever |
| `environments/<id>.json` | Each environment, named after the digest of what it holds. Only grows |
| `audit.jsonl` | The history. Only grows |
| `agent-token`, `shell-token`, `shell-sessions.json`, `secrets.json` | Credentials and keys |

| Only in memory | Limit |
| --- | --- |
| Requests, and results held for release | 50 open, 10 minutes |
| Sessions | 200 views |
| Program output, notifications, results sent to the shell, source errors | 100, 200, 100 and 50 |
| Rate limits | The last minute |

After a restart, programs stay stopped until you start them, and views get new sessions.

A source that stops is started again by the next call to it ([mcp-client.ts:569](../apps/daemon/src/sources/mcp-client.ts#L569)). If its tools changed in between, that call is refused, and wyco pauses the apps for which the change matters (T1). The shell says when a source has stopped, and why.

## 6. The daemon's files

Sorted into folders on 2026-12-26. No file imports another in a circle. The tests are sorted the same way.

| Folder | Holds | Files | Lines |
| --- | --- | --- | --- |
| `src` | What you run, and what others import | `index` (starts the daemon), `pair`, `secret`, `exports` | 223 |
| `http` | Who is calling, the routes, the shell's page | `app`, `auth`, `context`, `answers`, `app-routes`, `call-routes`, `shell-routes`, `shell-page` | 1,005 |
| `gate` | The gate and its rules | `gate`, `difc`, `escalation`, `tiers`, `approvals`, `audit`, `ratelimit`, `validator`, `projector`, `environments`, `access` | 3,422 |
| `apps` | Installed apps, their updates and their programs | `storage`, `saved-manifest`, `revisions`, `environment-store`, `slots`, `sessions`, `submissions`, `components`, `programs`, `supervisor`, `turns` | 1,883 |
| `sources` | `wyco.yaml`, MCP servers and their keys | `registry`, `mcp-client`, `secrets` | 1,237 |
| `build` | Types for agents, and compiling what they write | `codegen`, `compiler`, `tailwind` | 1,159 |
| `preview` | Opening a view with made-up data | `render-check`, `render-scripts`, `browser`, `sample` | 1,433 |

`gate.ts` is still the largest by far. Its 1,802 lines do nine jobs: drafts, updates and decisions, slots and sessions, the trace, props, lists for agents, app calls, agent calls, and program output (T9).

## 7. Where the code and design.md differ

| design.md or README says | The code |
| --- | --- |
| §7, M7: `components` is a map from a name to a component. M7 is marked implemented | Still exactly `view` and `watcher` ([core/manifest.ts:74](../packages/core/src/manifest.ts#L74)). Not listed as a follow-up |
| §2: `wyco connect`, `wyco wrap` and `unwrap`, reading other clients' settings, adjusting tiers from the approval screen | None of it exists. The first three are planned for 1.0 |
| §3: the shell shows stream states and where values came from | It uses neither |
| §1: every denial is recorded | Not when an agent names an unknown capability or tier, or sends wrong input. **Tried** |
| README: the view check "does not block the view" | Since M7 a broken view is refused ([submissions.ts:119](../apps/daemon/src/apps/submissions.ts#L119)) |

---

# Part 2: What pulls against what

## 8. Faults

wyco didn't do what it said in these places. F1, F2, F3 and F5 weakened consent, and F4 let an agent hide an app you approved. **Those five were fixed on 2026-12-26.** F6 let an app catch what you type elsewhere, and was found and fixed on 2026-12-28. Each was reproduced before and tried again after. The tests are in [consent.test.ts](../apps/daemon/test/gate/consent.test.ts), and for F5 in [sessions.test.ts](../apps/daemon/test/apps/sessions.test.ts) and [slots.test.ts](../apps/daemon/test/apps/slots.test.ts). The smaller ones are still open.

### F1. An app could loosen the input limits you set (fixed)

If `wyco.yaml` and the manifest both limited a capability's input, the two were merged and only the merged version was checked. For `pattern`, `enum` and `const` the app's value replaced yours, and limits the merge didn't know, such as `maxItems`, were dropped. With `pattern: ^/media/` in `wyco.yaml`, an app that asked for `pattern: .*` got `/etc/passwd` through to the source.

**Now** the input is checked against each set of limits by itself ([gate.ts:1378](../apps/daemon/src/gate/gate.ts#L1378)). The merged one is only for the types agents see. The approval screen still says only "Its input is limited" ([Disclosure.tsx:84](../apps/web-ui/src/components/Disclosure.tsx#L84)).

### F2. Labels you set for a whole source were ignored (fixed)

`defaults.labels` in `wyco.yaml` had no effect on tools of other MCP servers, because wyco's own guess came first. `defaults.effect` went the other way: it replaced even what a source declares, so `none` could hide a `destructive` tool.

**Now** wyco keeps what a source declares ([mcp-client.ts:520](../apps/daemon/src/sources/mcp-client.ts#L520)) apart from what it guesses. Your default labels are added to both, and a default effect can make a declared one stricter but not milder ([registry.ts:127](../apps/daemon/src/sources/registry.ts#L127)). At first, default labels replaced the guess. That dropped `external`, so marking a mail server `sensitive` did not make its sending tool ask. An override for one tool is still the last word.

### F3. A wider tier could go live without asking (fixed)

Whether a tier was wider depended on the order of the tiers, and that was the order in which someone had written them. With `full` written first, an update from `count` to `full` went live unasked. So did the `wyco.yaml` example in design.md §2.

**Now** wyco compares what the two tiers show ([tiers.ts:51](../apps/daemon/src/gate/tiers.ts#L51)), and asks unless the old one already showed all of the new one. The order no longer matters for this. A source's stated order is kept, and tiers you add go before the first one that shows more.

The first version of this fix still missed some changes to `exists`. A yes or no value counts as 1 either way, so an app that was allowed the `count` of a door lock could go to `exists` unasked, and see whether it was locked. The same went for chosen fields of a single object. Now two values that looked the same before must still look the same, or wyco asks. A test checks this for every pair of tiers, on five kinds of output.

### F4. Two apps could share a folder (fixed)

Characters that don't suit a file name become `_`, so `home/nas` and `home_nas` got the same folder. Once an agent had planned `home/nas`, the approved `home_nas` was missing after a restart. Planning needs no approval.

**Now** a new app's ID may only use letters, digits, `.`, `_` and `-`, and must not lead to another app's folder, whatever the case of its letters ([storage.ts:36](../apps/daemon/src/apps/storage.ts#L36)). Apps that already have another kind of ID keep it.

### F5. A view could stay open under looser rules (fixed)

You are asked before an app that reads private data sends anything out. An update that drops the private data goes live unasked, and the asking stops with it. A view that was open at the time went on, although the program may already have passed it private values. It could then send them out unasked. A new view could do the same if the program had been stopped before the update, because its last values were still handed to every view that opened.

**Now** what you are asked before a component's calls is part of its key ([slots.ts:165](../apps/daemon/src/apps/slots.ts#L165)). When an update changes that, the open view stops working and is loaded again. What the old program sent is dropped at the same moment, running or not ([programs.ts:52](../apps/daemon/src/apps/programs.ts#L52)).

### F6. A view could catch what you type elsewhere (fixed)

A view's code can ask the browser for the keyboard at any time. In Chrome that works for 5 seconds after you last clicked or typed in the view, and each key it catches renews them. In Firefox it works always, even if you never clicked into it. A test app that asked several times a second got everything typed into another app's field, and into the field where you type a name to allow a dangerous action. An app with a connection to the outside could have sent it on.

A modal dialog was no protection. The browser blocks the page behind it, but a view there still got every key typed into a field in the dialog. The panel for reviews had the same fault, and Escape didn't close it. Hiding a view or marking it `inert` didn't help either.

**Now** only a press or the Tab key moves the keyboard into a view ([viewFocus.ts](../apps/web-ui/src/viewFocus.ts)). It works in two ways:

* **Chrome:** when you leave a view, the shell ends what is left of the 5 seconds. After that it can't take the keyboard at all, not even for a moment.
* **All browsers:** if a view gets the keyboard and you didn't go there, the shell gives it back to where it was, down to the field.

The shell can't see clicks inside a view. The view's page reports them, on a line of its own that is set up before the app's code runs ([view.ts](../packages/core/src/view.ts)). The app can't use that line or fake a click.

Blocking keys inside each view instead would not be enough. An app that opens a page inside its view, or replaces its own page, gets rid of wyco's script there and still catches everything. The shell sees which view has the keyboard, whatever runs in it. Clicks in such a page are not reported, so the app can't keep the keyboard at all.

**Tried** in Chrome 159 and Firefox 154, with the test app, with one that asked every millisecond, and in Chrome with one that froze just when it was clicked. In Chrome none of them caught anything typed elsewhere. Apps that used those two tricks caught nothing either. The rules have tests in [viewFocus.test.ts](../apps/web-ui/test/viewFocus.test.ts), but no test starts a browser.

**What remains:**

* **Firefox, from one view to another.** A view that keeps trying still catches a key now and then. The app that asked several times a second caught 1 of 480 characters, and the one that asked every millisecond up to 5 of 48. With that one, 3 to 10 of 48 were missing from the field you typed in, so some reached neither view. The shell's own fields lost none. To end this, wyco would have to close a view that keeps trying.
* **Chrome, during the click itself.** Between pressing and letting go in another view, the old one can still take the keyboard for a moment, and lose it again.
* **Other browsers, older versions and screen readers** were not tried. A screen reader that moves the keyboard into a view without a click or the Tab key would be sent back.

### Smaller ones

* ~~**Lost capability.** Submitting source for a plan whose capability is no longer connected gives "Internal error" instead of the reason.~~ Fixed on 2026-12-28.
* **Last value lost.** A program that finishes right after sending a value can lose it ([compiler.ts:425](../apps/daemon/src/build/compiler.ts#L425)). Seen in 6 of 30 runs under load.
* **Wrong reason.** If the daemon can't be reached, a view is told "This app was updated" ([SandboxedViewHost.tsx:247](../apps/web-ui/src/components/SandboxedViewHost.tsx#L247)).

## 9. Tensions

Ordered by how much they matter for what comes next. "I would" is my suggestion, not a decision.

### T1. What an approval covers

You approve names: this capability, at this tier. What the names meant belonged to the source, and could change later without anyone being asked.

**Tried** on 2026-12-26, on an approved app:

| The source later says | What happens |
| --- | --- |
| Another capability is now `sensitive` | External calls start asking. Good |
| This capability is now `mutating` | It keeps running without asking |
| Tier `few` now means everything | Everything is passed on |
| Tier `few` no longer exists | The app's calls fail with an internal error |

A source also vouches for itself: any MCP server that sends wyco's metadata counts as trusted to label itself, and the shell doesn't mention it ([mcp-client.ts:487](../apps/daemon/src/sources/mcp-client.ts#L487)).

**Options**
* Save what each capability meant with the revision. If it is wider at the next start, treat it like an update that waits for you.
* Accept it, since you chose the source, and say so in design.md.

**Decided:** the first, and further. The meaning is saved as an environment, which code and approvals depend on. If a source change breaks either, the app pauses. See [design.md](design.md), M7.5.

**Now** that is how it works. Calls go by the saved meaning, so an app gets the fields you approved whatever its tier is called now, and a source that drops a label or an effect takes no protection away. An update that would take over a changed meaning asks you. An app whose record is missing doesn't run until you allow it again ([gate.ts:465](../apps/daemon/src/gate/gate.ts#L465)).

An app pauses when a source adds a label, gets a stricter effect or another shape, or no longer offers something the app uses. wyco compares at the start and when a stopped source starts again ([escalation.ts:73](../apps/daemon/src/gate/escalation.ts#L73)). Nothing in the table above happens any more. A source that changes its tools while it runs is not noticed until it starts again.

### T2. Components have fixed names in some places and free names in others

Revisions, slots and the trace accept any component name. The manifest, sessions, the compiler, the comparison and the supervisor know only `view` and `watcher`: about 100 lines in 14 files. The supervisor allows one program per app ([supervisor.ts:66](../apps/daemon/src/apps/supervisor.ts#L66)).

When this was written, M8 was to add `allowed_state` to every component, and M8.5 to allow several of each. Each feature added before the change would make the change bigger.

**Decided:** the fixed names stay. An application has at most one view and one program, and one that needs more contains other applications, whose parts get longer names such as `nas/view`. See [design.md](design.md), M8.5.

### T3. An app listed its capabilities twice (fixed)

The app had grants, and each component repeated the names it might use. The tier belongs to the grant, so a view can't have `count` while the program has `full`. A grant that no component used was accepted, and still counted when wyco decided whether to ask.

**Options**
* Move grants into the components, and work out the app's total from them.
* Keep both, and refuse grants that nothing uses.

**Decided:** neither. The application keeps the grants, and each grant lists the components that use it, at least one. See [design.md](design.md), M7.5.

**Now** that is how it works. Apps saved in the old form are converted each time they are read ([saved-manifest.ts:43](../apps/daemon/src/apps/saved-manifest.ts#L43)), and their files stay as they are. A grant that such an app never used is dropped, and you have to allow the app again (T1).

### T4. Two sets of rules for one action

| | An agent's own call | An app's call |
| --- | --- | --- |
| `mutating` | Asks every time | Asks if the app can read something `untrusted`, or if its manifest says to |
| `external` | Asks every time | Asks if the app can read something `sensitive` |
| `destructive` | You type the name | One click. You type if the app can read both `sensitive` and `untrusted` |
| `sensitive` result | You release it | Stays on this computer |
| Rate limit | None. **Tried:** 500 in a row | If the manifest sets one |

Most of this is right: you approved the app, and its data stays here. Two rows look accidental. `destructive` is weaker for apps, and nothing limits agents. The rate limit on an app is also the app's own choice.

**I would** keep two sets, write the table into design.md §4, and decide those two rows on purpose.

**Since 2026-12-27** an app that can read what others wrote asks before every change. Until then `untrusted` only counted together with `sensitive`, so such an app could post or switch something without asking. The app's column is now in design.md §4. The two rows are still open.

### T5. Two ways of asking you

| | Request | Waiting update |
| --- | --- | --- |
| About | One call or props update | What an app may do from now on |
| Kept | In memory, 10 minutes | On disk, until you decide |
| Tied to what you saw by | The stored input | A digest |
| Code | ([approvals.ts:81](../apps/daemon/src/gate/approvals.ts#L81)) | ([gate.ts:1052](../apps/daemon/src/gate/gate.ts#L1052)) |

M8 adds questions of both kinds: whether saved data is private, whether to delete it. M10 needs a request that outlives 10 minutes and a restart.

**I would** keep both and make the difference a rule: a question about *one act* is a request, and one about *what is allowed from now on* is durable. One detail to fix: for an app's call, the request status `running` really means "allowed, not used yet" ([approvals.ts:251](../apps/daemon/src/gate/approvals.ts#L251)).

### T6. `lifecycle` answers two questions at once

It says both whether an app is installed and whether its program runs. The gate and the supervisor both write it ([gate.ts:660](../apps/daemon/src/gate/gate.ts#L660)) ([supervisor.ts:208](../apps/daemon/src/apps/supervisor.ts#L208)). Each question already has a better answer: the slot, and `isRunning`. The shell doesn't read it. Planning always reports `planned`, even for an installed app ([gate.ts:1041](../apps/daemon/src/gate/gate.ts#L1041)).

Similarly, `meta.json` keeps a second copy of the approved manifest that is read only to offer apps from before M7 to you again ([gate.ts:471](../apps/daemon/src/gate/gate.ts#L471)).

**I would** remove both, and tell agents `installed`, `waiting` and `running` separately.

### T7. The tier rule is written three times

Once for values ([projector.ts:111](../apps/daemon/src/gate/projector.ts#L111)), once for types ([projector.ts:232](../apps/daemon/src/gate/projector.ts#L232)), once for the approval screen ([describe.ts:36](../apps/web-ui/src/describe.ts#L36)). The first two disagree on less common shapes. **Tried:**

| Output | Value passed on | Type the agent sees |
| --- | --- | --- |
| A list that may be null | The chosen fields | An empty object |
| An object or null | The chosen fields | An empty object |
| An object that is null | Left out | Required |
| A list of lists | A list of empty objects | The chosen fields |

Nothing leaks: the value is what counts, and it never holds more than the tier. But an agent can't write a working view for these. Other MCP servers are the likeliest to have such outputs. What a source returns is also never checked against the schema it gave, so a view can get something else than its types say. **Tried.**

**I would** put one version in `packages/core`, with one set of examples that all three must pass.

### T8. The daemon and the shell share no types

The shell retypes about ten of the daemon's answers by hand ([api.ts:41](../apps/web-ui/src/api.ts#L41)). The largest, the list of apps, has no type in the daemon either ([http/app-routes.ts:84](../apps/daemon/src/http/app-routes.ts#L84)). A renamed field would compile and fail in the browser.

One link is hidden: the daemon writes the reasons for asking as English sentences ([escalation.ts:97](../apps/daemon/src/gate/escalation.ts#L97)), and the shell filters them by their wording ([ReviewPanel.tsx:39](../apps/web-ui/src/components/ReviewPanel.tsx#L39)).

**I would** make reasons into data, such as `{ kind: "wider_tier", capability, from, to }`, and let the shell word them. Then move the answer types to a place both can import.

### T9. `gate.ts` is where everything meets

It is more a matter of size than of tangle. The rules already sit in small files that know nothing of the gate. What is left in `gate.ts` falls into three parts that share little:

| Part | Holds |
| --- | --- |
| Apps | Drafts, updates, decisions, slots, props |
| Calls | Sessions, app calls, agent calls, confirmations |
| History | The trace, past updates, where access came from |

The gate also works without a store, through separate branches that invent an installation ([gate.ts:616](../apps/daemon/src/gate/gate.ts#L616)). The real daemon always has a store, so only tests use them.

The files are in folders now, and `index.ts` only starts the daemon. **I would** split the gate next, along the table above.

### T10. Two ways of announcing a change

`slots$` and `programChanges$` are observables. Props, results, requests, notifications and program output are sets of callbacks. `/events/sse` joins six of them by hand ([http/shell-routes.ts:49](../apps/daemon/src/http/shell-routes.ts#L49)).

**I would** use observables for all of them. It fits the direction you chose for slots and for calls.

### T11. The history couldn't say "the user"

**Done on 2026-12-26.** An actor was `agent` or `app`, so an app you approved was recorded as approving itself, and props you changed as changed by an agent.

Now there are four ([core/consent.ts:76](../packages/core/src/consent.ts#L76)): the agent or app that made a call, `user` for what you decide, and `policy` where wyco followed its own rules without asking you. `requested_by` keeps who had asked. A revision remembers who sent it, so that is known after a restart too. Your credential is what makes you the user ([http/auth.ts:16](../apps/daemon/src/http/auth.ts#L16)); the name an agent gives itself proves nothing.

Older records are kept as they were written, so they still name the app or the agent.

### T12. Three default tiers

| Where the tier is left out | You get |
| --- | --- |
| A manifest | `full` ([core/manifest.ts:30](../packages/core/src/manifest.ts#L30)) |
| An agent's own call | The first one listed ([gate.ts:1555](../apps/daemon/src/gate/gate.ts#L1555)) |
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

How much is told also differs: a stream passes on the source's own error text to the app, and a single call doesn't ([supervisor.ts:378](../apps/daemon/src/apps/supervisor.ts#L378)).

**I would** use one form for all routes, with T8.

## 10. Things nothing uses

One is left: **status frames** ([compiler.ts:173](../apps/daemon/src/build/compiler.ts#L173)) ([compiler.ts:251](../apps/daemon/src/build/compiler.ts#L251)). The daemon and the shell send them, and both runtimes ignore them, so a view can't tell that it is waiting for you. A view that could show "waiting for you" would be better than one that seems stuck, so I would connect them rather than remove them.

The rest of this list was removed on 2026-12-26: `seq` on signals, `StreamStatus`, `WycoError`, four helpers that only their own tests used, `signals` on a call's result, the outcome `modified`, the lifecycle `draft`, `outputTypeName`, `POST /apps/:id/props` and `packages/shared`.

Also worth knowing: the evals judge code with their own type-checker and hand-written types ([evals/typecheck.ts:33](../packages/evals/src/typecheck.ts#L33)). Only the comparison of view libraries uses the daemon's. A model can pass an eval with code the daemon would refuse.

## 11. What the next milestones will press on

| Milestone | Needs | Meets |
| --- | --- | --- |
| **M8** Private state | A new kind of access for each component | T2, T3 |
| | To remember the labels of every source, past ones too | T1 |
| | New durable questions | T5 |
| | Somewhere to live that isn't `gate.ts` | T9 |
| **M8.5** Combined applications | Several views and programs under one approval | T2 |
| **M9** Saved copies | Several running programs for one component | T2: programs are found by app only |
| **M10** Send to agent | Requests that outlive a restart | T5 |

## 12. An order that would work

The first four are now planned as M7.5 in [design.md](design.md).

1. ~~**F1 to F5.** Small, and each one is a promise wyco makes today.~~ Done. The smaller faults in §8 are left.
2. ~~**T9, moving files only.** Everything after it is easier to review.~~ Done. Splitting `gate.ts` is left.
3. ~~**T3.** One list of access.~~ Done. T2 needs no change of its own any more.
4. ~~**T1.** It shapes what M8 has to store.~~ Done.
5. **T12.** Small, whenever convenient. ~~T11~~ is done.
6. **M8.** Part of 1.0 since 2026-12-27.

T5 needs only a decision. The rest can wait until something touches them.

### Questions only you can answer

1. ~~Should a source that changes what a capability means need your approval again? (T1)~~ Yes, and the app waits until you decide.
2. ~~Should different parts of an app be able to have different tiers? (T3)~~ Not within one app. In a combined one, each inner app has its own grants.
3. Should a `destructive` call from an app be typed, as it is for an agent? (T4)
4. Should agents have a rate limit? (T4)
5. ~~Is `wyco wrap` still part of the plan? (§7)~~ Yes, for 1.0, after a milder `wyco connect` that leaves the agent's own tools alone.
