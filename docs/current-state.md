# wyco as it is now

> Written on 2026-12-26. Part 1 was written again on 2026-12-29, when units replaced apps ([remodel.md](remodel.md#step-2-planned)), and brought up to date on 2026-12-31 for inputs, the split of the gate, calls of units by agents, and control of a device, and on 2027-01-01 for drafts, optional parts, what agents may do, and all its line numbers. In part 2, line numbers are from the day of each entry and will drift.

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
* **Everything passes through the daemon's gate.** Views, programs and agents reach a source, or each other, in no other way.

| Part | Lines | Job |
| --- | --- | --- |
| `apps/daemon` | 12,695 | Rules, storage, building and checking views, running programs, HTTP |
| `apps/web-ui` | 5,590 | The shell: approvals, questions, tiles, history |
| `apps/mcp-server` | 753 | Turns agents' MCP calls into HTTP calls, and starts the daemon if needed |
| `packages/core` | 779 | Shared types, wire frames, the sandbox document, the guide for writing views |
| `packages/sdk` | 730 | For writing sources: `request`, `stream`, `action`, `control` |
| `packages/evals` | 4,755 | Measures how well models write units, and whether private data stays private |

## 2. The ideas

### What can be reached

| Idea | What it is | Who sets it |
| --- | --- | --- |
| **Source** | An MCP server listed in `wyco.yaml`, running as its own process | You |
| **Capability** | One thing that can be called: shape, labels, `asks_when`, schemas, tiers ([core/capability.ts:48](../packages/core/src/capability.ts#L48)). Most belong to a source. An approved unit with an output is one too, and then `units` is its source ([environments.ts:354](../apps/daemon/src/gate/environments.ts#L354)) | The source, and your overrides in `wyco.yaml` |
| **Shape** | `request` reads one value, `stream` reads many, and `action` does something | The source, and your overrides |
| **Labels** | `sensitive`, `untrusted`, `external` | The source, or wyco's cautious guess for other MCP servers. `private` in `wyco.yaml` answers for a whole source whether it is `sensitive`. For a unit, wyco works them out from all that it can read |
| **When it asks** | `never`, `tainted` or `always`, and only for an `action` | Same. Using a unit asks nothing by itself: what the unit calls is decided there |
| **Tier** | How much of an output is passed on: a list of fields, or `exists`, `count`, `full` | The source, and your overrides. A unit has only `full` |

An **action** runs once and to its end. Everything else can be cancelled.

### What an agent builds

| Idea | What it is |
| --- | --- |
| **Unit** | One piece of code and its manifest. Its ID has no dot, so it can't be mistaken for a source's capability. The shell makes the title from it: `hot-shares` is "Hot shares" |
| **Manifest** | `purpose`, `runs`, `uses`, and an `input` or an `output` ([core/manifest.ts:55](../packages/core/src/manifest.ts#L55)) |
| **Runs** | On the `screen`, as a React view in the browser, or in the `background`, as an RxJS program in Deno. In this document, "view" and "program" mean the two kinds |
| **Grant** | One entry in `uses`: a capability or another unit, at one tier. Optional limits: `confirm`, calls per minute, input |
| **Input** | Data that a unit is given, separately from the code. A view gets it from an agent, and a program from the unit that uses it |
| **Output** | What a program sends to the units that use it. A view can't have one yet |
| **Plan** | One or more units that an agent plans together |
| **Draft** | The latest manifest and source of a unit, possibly unfinished. Never runs |
| **Optional** | What a unit can do without, marked in its manifest. You can turn it off, and the code then finds `undefined` |

### What is installed

| Idea | What it is |
| --- | --- |
| **Revision** | One complete version of a unit: manifest, source and built code, with a digest. Never changes ([revisions.ts:88](../apps/daemon/src/units/revisions.ts#L88)) |
| **Environment** | What a revision could use when it was saved, and what each capability meant: shape, labels, `asks_when`, the fields its tier passes on, limits, and what its calls ask and why ([environments.ts:85](../apps/daemon/src/gate/environments.ts#L85)). Units can share one. Builds, the approval screen and calls go by it |
| **Installation** | One installed unit: which revision is active, which waits, and what was decided ([revisions.ts:40](../apps/daemon/src/units/revisions.ts#L40)) |
| **Slot** | The live view of an installation: `active$`, `waiting$` and `current$`, the version in use ([slots.ts:45](../apps/daemon/src/units/slots.ts#L45)) |

### What happens while it runs

| Idea | What it is |
| --- | --- |
| **Session** | Permission for one open view or running program to make calls. Ends when the unit is replaced, closed or paused, or when an update changes what you are asked before its calls ([caller.ts:34](../apps/daemon/src/units/caller.ts#L34)) |
| **Pause** | What wyco does with a unit while something it uses is stricter than you approved, or gone. Worked out live, never saved ([escalation.ts:113](../apps/daemon/src/gate/escalation.ts#L113)) |
| **Signal** | A value with where it came from: `value`, `sources`, `timestamp` ([core/signal.ts:23](../packages/core/src/signal.ts#L23)) |
| **Request** | A question to you about one call or a new input. Expires after 10 minutes ([approvals.ts:15](../apps/daemon/src/gate/approvals.ts#L15)) |
| **Decision record** | One line in the history ([core/consent.ts:126](../packages/core/src/consent.ts#L126)) |
| **Trace** | The part of a record that names the revision, the unit and the update that gave the access |

### How they fit together

```mermaid
flowchart TD
    Source --> Capability
    Capability -->|named, at a tier| Grant
    Grant --> Manifest
    Manifest --> Draft
    Draft -->|complete and builds| Revision
    Revision -->|waits, or goes live| Slot
    Slot -->|with an output| Capability
    Slot -->|version in use| Session
    Session --> Call
    Capability -->|labels, effect, tier| Call
    Call --> Signal
    Call --> Record[Decision record]
```

A call depends on two chains, and they are fixed at different times. What the unit may use is fixed at approval. What a capability means is fixed then too, and saved. A source can't take anything away from it later, and one that adds to it pauses the unit. [Tension 1](#t1-what-an-approval-covers) is about that.

## 3. The six paths

### An agent submits units

1. **Plan.** `planUnits` checks the manifests, works out what each unit may use with the new versions of the others, and returns the types ([gate.ts:888](../apps/daemon/src/gate/gate.ts#L888)) ([unit-set.ts:108](../apps/daemon/src/gate/unit-set.ts#L108)).
2. **Try.** `SubmissionQueue` keeps what the agent sends in the draft of the unit, type-checks and bundles it against the drafts that it uses, and opens a view in a hidden browser with made-up data ([submissions.ts:93](../apps/daemon/src/units/submissions.ts#L93)). As often as needed. The user isn't asked, and what they use stays as it is.
3. **Submit.** The agent names units, and sends no code. Each is built again, after those that it uses, and views are opened again ([submissions.ts:112](../apps/daemon/src/units/submissions.ts#L112)). An approved unit that uses one of these, and would stop with the new version, is built again too. If one doesn't build, or a view is broken, nothing changes for any of them.
4. **Save.** Each becomes a revision ([gate.ts:725](../apps/daemon/src/gate/gate.ts#L725)), and its draft ends.
5. **Compare.** `escalationReasons` lists what widened since the active revision, and what its sources mean differently since ([escalation.ts:146](../apps/daemon/src/gate/escalation.ts#L146)). A first install always waits.
6. **Decide.** Nothing widened: it goes live. Otherwise it waits for you. You can turn off what is optional, and the digest is for exactly that choice. One decision covers all waiting units that need each other ([gate.ts:631](../apps/daemon/src/gate/gate.ts#L631)), and your answer must carry the digest of what you were shown ([gate.ts:1663](../apps/daemon/src/gate/gate.ts#L1663)).
7. **Follow.** The slots change. Programs restart, and open views reload or offer to.

### A unit calls a capability

`callAsUnit` ([calls.ts:339](../apps/daemon/src/gate/calls.ts#L339)) checks, in this order, the last ones in `start`:

1. The session is still current. While the unit is paused, none is.
2. The unit may use the capability.
3. The capability is available.
4. The input fits what you approved, and what the source accepts now.
5. You have confirmed, if that is needed. What everything above a run can read counts too. Only an open view, and what runs for it, can wait for you.
6. The rate limit.

It records the decision, then runs the call. If the answer isn't in the form you approved, the unit doesn't get it ([calls.ts:789](../apps/daemon/src/gate/calls.ts#L789)). `run` cuts the value down to the tier and wraps it in a signal ([calls.ts:816](../apps/daemon/src/gate/calls.ts#L816)). It is the only place that runs a capability.

### A unit uses another one

That is a call like any other, with the ID of the unit. If the program takes an input or gives one answer, each call has a run of its own, which ends with the call. Any other program has one run for all. `ProgramRunner` starts the program with its first follower and stops it a few seconds after the last one leaves ([programs.ts:38](../apps/daemon/src/units/programs.ts#L38)). You can switch a program on, and then it runs without any.

Each value that a program sends is checked against its output schema, wrapped in a signal, and kept (the last 100) for units that follow later ([supervisor.ts:151](../apps/daemon/src/units/supervisor.ts#L151)).

### An agent calls a capability itself

`invokeAsAgent` ([calls.ts:487](../apps/daemon/src/gate/calls.ts#L487)) asks by the same rule as a unit's call ([difc.ts:31](../apps/daemon/src/gate/difc.ts#L31)), as if the agent could read everything. It may ask before running, hold the result until you release it, or both. The agent gets a request ID and collects the outcome later, once. It can call a unit in the same way. If that can read private data, the agent hears nothing of how the run went, unless you release it ([remodel.md](remodel.md#messages-and-calls-by-agents-built)).

### An agent switches a program

`request` of `AgentSwitching` (`gate/agent-switching.ts`) asks you, unless you let agents do this without a question for now. Then `ProgramRunner` starts or stops the program, as it does for you. The start counts as a press, so the program gets the light at once. If you weren't asked, it doesn't count while you have locked the light. The agent never hears whether the program was on already or how it went ([remodel.md](remodel.md#agents-that-switch-programs-built)).

### An agent gives a view another input

`updateInput` ([gate.ts:795](../apps/daemon/src/gate/gate.ts#L795)) checks it against the schema in the manifest. If the unit, or one that it passes input to, can send or change something, you see the new values first. For a new unit that is a second question, besides its approval.

### You remove a unit

`removeUnit` ([gate.ts:1021](../apps/daemon/src/gate/gate.ts#L1021)) renames the unit's folder, drops the unit and publishes an empty slot. Its view or program ends because it follows the slot, and units that use it pause. Then the history gets a record, and the files are deleted, with an environment that no other unit uses. Whatever is still there after a crash is deleted at the next start. Only the shell can ask for this.

## 4. Who decides what

| Question | Decided in | Based on |
| --- | --- | --- |
| Which routes may this caller use? | ([auth.ts:124](../apps/daemon/src/http/auth.ts#L124)) | Shell cookie or agent token |
| Does this update need you? | ([escalation.ts:146](../apps/daemon/src/gate/escalation.ts#L146)) | Two manifests, and the saved environments of both |
| Does this call need you? | ([difc.ts:31](../apps/daemon/src/gate/difc.ts#L31)) | Its labels and `asks_when`, `confirm`, and the labels of all that the caller can read. For a unit the approved ones ([access.ts:48](../apps/daemon/src/gate/access.ts#L48)), and for an agent all of them |
| May an agent call this at all, and get the result? | ([agent-permissions.ts:98](../apps/daemon/src/gate/agent-permissions.ts#L98)) | Labels, `asks_when`, what you chose on the page "Agents", and `agent_access: deny` in `wyco.yaml` |
| Does an agent's switch of a program need you? | `gate/agent-switching.ts` | What the program changes, and whether agents may do that themselves. Or what you chose for it on the page "Agents" |
| Does a new input need you? | ([gate.ts:1354](../apps/daemon/src/gate/gate.ts#L1354)) | Whether the agent may do itself, for good, what the unit and those that it passes input to can do |
| How much of the output is passed on? | ([projector.ts:68](../apps/daemon/src/gate/projector.ts#L68)) | The tier, as it was approved |
| Is the input allowed? | ([calls.ts:396](../apps/daemon/src/gate/calls.ts#L396)) | The approved schema, your limits, the unit's own limits, and the source's schema now |
| May this app change the device now? | `control.ts`, asked in `start` of `calls.ts` | Which run has it, what that uses, what the user pressed or answered, and whether they locked the device |
| Is a capability offered to agents as a tool of its own? | ([mcp/index.ts:206](../apps/mcp-server/src/index.ts#L206)) | Shape and labels |

## 5. What is kept

| On disk, in `~/.wyco` | Holds |
| --- | --- |
| `units/<unit>/unit.json` | The input, and the draft if there is one: manifest, code, and what to open the view with |
| `units/<unit>/installation.json` | Active and waiting revision, decisions. With each update that went live, which update gave the unit its access, and what you turned off |
| `units/<unit>/revisions/<id>/` | Each revision and who sent it, until you remove the unit |
| `environments/<id>.json` | Each environment, named after the digest of what it holds. Deleted with the last unit that uses it |
| `devices.json` | Which devices you locked, and until when. Which app may always interrupt which |
| `agents.json` | What agents may do without asking, or not at all, and until when |
| `audit.jsonl` | The history. Only grows |
| `agent-token`, `shell-token`, `shell-sessions.json`, `secrets.json` | Credentials and keys |

Apps from before 2026-12-29 are still in `~/.wyco/apps`. Nothing reads them.

| Only in memory | Limit |
| --- | --- |
| Requests, and results held for release | 50 open, 10 minutes |
| Sessions | 200 views |
| Program output, notifications, results sent to the shell, calls that went wrong | 100, 200, 100 and 50 |
| Rate limits | The last minute |
| Whether agents may switch programs without asking | Until the time you chose, or until wyco stops |
| Who has a device, who else wants it, and how it was before | One entry for each run. When wyco stops, the device is restored |

After a restart, a program stays stopped until you switch it on or a view follows it, and views get new sessions.

A source that stops is started again by the next call to it. If its tools changed in between, that call is refused, and wyco pauses the units for which the change matters (T1). The shell says when a source has stopped, and why.

## 6. The daemon's files

No file imports another in a circle. The tests are sorted the same way.

| Folder | Holds | Files | Lines |
| --- | --- | --- | --- |
| `src` | What you run, and what others import | `index` (starts the daemon), `open`, `shell-window`, `pair`, `secret`, `problems`, `exports` | 355 |
| `http` | Who is calling, the routes, the shell's page | `app`, `auth`, `context`, `answers`, `unit-routes`, `call-routes`, `shell-routes`, `shell-page` | 1,418 |
| `gate` | What units may do, and every call | `gate`, `calls`, `unit-set`, `difc`, `escalation`, `tiers`, `approvals`, `audit`, `ratelimit`, `validator`, `projector`, `environments`, `access`, `planned`, `turned-off`, `blocked`, `inbox`, `control`, `device-choices`, `agent-permissions`, `agent-switching`, `saved-file` | 6,270 |
| `units` | Installed units, their updates and their programs | `storage`, `revisions`, `environment-store`, `old-environments`, `slots`, `sessions`, `caller`, `submissions`, `edits`, `code`, `programs`, `supervisor`, `turns` | 2,522 |
| `sources` | `wyco.yaml`, MCP servers and their keys | `registry`, `mcp-client`, `secrets` | 1,379 |
| `build` | Types for agents, and compiling what they write | `codegen`, `compiler`, `tailwind` | 1,080 |
| `preview` | Opening a view with made-up data | `render-check`, `render-scripts`, `browser`, `sample` | 1,752 |

The gate has two halves. `calls.ts` (972 lines) decides on every call by a unit or an agent, and is the only place that runs a capability. `gate.ts` (1,714 lines) keeps the units: drafts, updates and your decisions, slots, inputs, the trace and past updates. Calls read what units may do and never change it. `gate.ts` is still the largest file (T9).

## 7. Where the code and design.md differ

| design.md or README says | The code |
| --- | --- |
| §2: `wyco connect`, `wyco wrap` and `unwrap`, reading other clients' settings, adjusting tiers from the approval screen | None of it exists. The first three are planned for 1.0 |
| §3: the shell shows stream states and where values came from | It uses neither |
| §1: every denial is recorded | Not when an agent names an unknown capability or tier, or sends wrong input. **Tried** |
| README: the view check "does not block the view" | Since M7 a broken view is refused ([submissions.ts](../apps/daemon/src/units/submissions.ts)) |

---

# Part 2: What pulls against what

## 8. Faults

wyco didn't do what it said in these places. F1, F2, F3 and F5 weakened consent, and F4 let an agent hide an app you approved. **Those five were fixed on 2026-12-26.** F6 let an app catch what you type elsewhere, and was found and fixed on 2026-12-28. Each was reproduced before and tried again after. The tests are in [consent.test.ts](../apps/daemon/test/gate/consent.test.ts), and for F5 in [sessions.test.ts](../apps/daemon/test/units/sessions.test.ts) and [slots.test.ts](../apps/daemon/test/units/slots.test.ts). Of the smaller ones some are open.

### F1. An app could loosen the input limits you set (fixed)

If `wyco.yaml` and the manifest both limited a capability's input, the two were merged and only the merged version was checked. For `pattern`, `enum` and `const` the app's value replaced yours, and limits the merge didn't know, such as `maxItems`, were dropped. With `pattern: ^/media/` in `wyco.yaml`, an app that asked for `pattern: .*` got `/etc/passwd` through to the source.

**Now** the input is checked against each set of limits by itself ([gate.ts:1489](../apps/daemon/src/gate/gate.ts#L1489)). The merged one is only for the types agents see. The approval screen still says only "Its input is limited" ([Disclosure.tsx:84](../apps/web-ui/src/components/Disclosure.tsx#L84)).

### F2. Labels you set for a whole source were ignored (fixed)

`defaults.labels` in `wyco.yaml` had no effect on tools of other MCP servers, because wyco's own guess came first. `defaults.effect` went the other way: it replaced even what a source declares, so `none` could hide a `destructive` tool.

**Now** wyco keeps what a source declares ([mcp-client.ts:515](../apps/daemon/src/sources/mcp-client.ts#L515)) apart from what it guesses. Your default labels are added to both, and a default effect can make a declared one stricter but not milder ([registry.ts:127](../apps/daemon/src/sources/registry.ts#L127)). At first, default labels replaced the guess. That dropped `external`, so marking a mail server `sensitive` did not make its sending tool ask. An override for one tool is still the last word. Since 2027-01-01, `shape` and `asks_when` take the place of `effect`.

### F3. A wider tier could go live without asking (fixed)

Whether a tier was wider depended on the order of the tiers, and that was the order in which someone had written them. With `full` written first, an update from `count` to `full` went live unasked. So did the `wyco.yaml` example in design.md §2.

**Now** wyco compares what the two tiers show ([tiers.ts:74](../apps/daemon/src/gate/tiers.ts#L74)), and asks unless the old one already showed all of the new one. The order no longer matters for this. A source's stated order is kept, and tiers you add go before the first one that shows more.

The first version of this fix still missed some changes to `exists`. A yes or no value counts as 1 either way, so an app that was allowed the `count` of a door lock could go to `exists` unasked, and see whether it was locked. The same went for chosen fields of a single object. Now two values that looked the same before must still look the same, or wyco asks. A test checks this for every pair of tiers, on five kinds of output.

### F4. Two apps could share a folder (fixed)

Characters that don't suit a file name become `_`, so `home/nas` and `home_nas` got the same folder. Once an agent had planned `home/nas`, the approved `home_nas` was missing after a restart. Planning needs no approval.

**Now** a new app's ID may only use letters, digits, `.`, `_` and `-`, and must not lead to another app's folder, whatever the case of its letters ([storage.ts](../apps/daemon/src/units/storage.ts)). Apps that already have another kind of ID keep it.

### F5. A view could stay open under looser rules (fixed)

You are asked before an app that reads private data sends anything out. An update that drops the private data goes live unasked, and the asking stops with it. A view that was open at the time went on, although the program may already have passed it private values. It could then send them out unasked. A new view could do the same if the program had been stopped before the update, because its last values were still handed to every view that opened.

**Now** what you are asked before a component's calls is part of its key ([slots.ts](../apps/daemon/src/units/slots.ts)). When an update changes that, the open view stops working and is loaded again. What the old program sent is dropped at the same moment, running or not ([programs.ts](../apps/daemon/src/units/programs.ts)).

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
* ~~**Last value lost.** A program that finishes right after sending a value can lose it.~~ Fixed on 2026-12-28. It was more than the last value: everything still queued was lost, and so were messages and errors written at the end. Seen in 8 of 40 runs, and in none of 240 since. Programs built before keep the fault until they are submitted again.
* ~~**Wrong reason.** If the daemon can't be reached, a view is told "This app was updated".~~ Fixed on 2026-12-28 ([viewCalls.ts:58](../apps/web-ui/src/viewCalls.ts#L58)).
* ~~**A program could end wyco.** Writing to a program that had just ended raised an error that nobody caught, and the whole daemon stopped. So it did if Deno was missing.~~ Found while fixing the lost values, and fixed on 2026-12-28.
* ~~**A line could end wyco too.** The whole daemon stopped if a source wrote `null` where a message belongs, or an error whose message was no text. Messages with U+2028 or U+2029 in a text were lost. And wyco didn't start at all if a source described a tool in the wrong form.~~ Fixed on 2026-12-28 ([lines.ts:6](../packages/core/src/lines.ts#L6)).
* ~~**A field called `constructor`.** If a source has an optional input with that name, calls without it were refused. As an output, it could make planning or the call fail.~~ Fixed on 2026-12-28 ([validator.ts:19](../apps/daemon/src/gate/validator.ts#L19)).
* ~~**A field listed as held back.** If a part of an output may be null and an app got some of its fields, the approval screen listed the whole part as held back.~~ Fixed on 2026-12-28 ([describe.ts:21](../apps/web-ui/src/describe.ts#L21)).

Found on 2026-12-28 and still open:

* ~~**Six connections.** A browser allows six connections to wyco at a time, over all its tabs. Each stream in an open view held one, and so did the shell itself. With six of them open, everything else waited, your answers included.~~ Fixed on 2026-12-31: each page now has one connection for all streams of its views ([pageConnection.ts](../apps/web-ui/src/pageConnection.ts)). So only more than five open wyco tabs would still get in each other's way.
* ~~**A limit could forbid every call.** If an app limited one input and added `additionalProperties: false`, the fields it didn't list were refused, also those the call needs. wyco accepted the manifest, and the preview found nothing wrong.~~ Found in [4 of 34 apps](remodel.md#before-step-2-measured) by a small local model, and fixed on 2026-12-29: wyco refuses such a plan and names the fields. The preview still answers calls that wyco would refuse for another reason, such as a value above the limit.
* **Programs stay off after a restart.** Since 2026-12-29 a view that follows one starts it again. One that you had switched on, and that no open view uses, stays off without a word.
* **A question that is open when wyco stops** reaches the app as "User denied".
* **Ctrl-C twice** can leave a slow source running.
* **Some input schemas can't be checked.** If a source describes its input with a pattern that JavaScript doesn't know, an older `$schema` or the same `$id` twice, no app can call that tool ([validator.ts:40](../apps/daemon/src/gate/validator.ts#L40)).
* **A program can fill wyco's memory.** wyco keeps the last 100 values of each program, however large they are. **Tried:** 30 values of 100 MB ended the daemon.
* **An optional input can count as required.** In a source written with `@wyco/sdk`, that happens to a field with something around its `.optional()` or `.default()`, such as `.transform()` or `.refine()`. Calls without it are refused.
* **A view counts as tested** although a source describes its answers differently since. The check belongs to the built view, and types aren't part of that.
* **Under `pnpm dev`** Vite keeps the streams open when the daemon stops, so views don't notice.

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

A source also vouches for itself: any MCP server that sends wyco's metadata counts as trusted to label itself, and the shell doesn't mention it ([mcp-client.ts:482](../apps/daemon/src/sources/mcp-client.ts#L482)).

**Options**
* Save what each capability meant with the revision. If it is wider at the next start, treat it like an update that waits for you.
* Accept it, since you chose the source, and say so in design.md.

**Decided:** the first, and further. The meaning is saved as an environment, which code and approvals depend on. If a source change breaks either, the app pauses. See [design.md](design.md), M7.5.

**Now** that is how it works. Calls go by the saved meaning, so an app gets the fields you approved whatever its tier is called now, and a source that drops a label or asks less often takes no protection away. An update that would take over a changed meaning asks you. An app whose record is missing doesn't run until you allow it again ([gate.ts:487](../apps/daemon/src/gate/gate.ts#L487)).

An app pauses when a source adds a label, gets an action that asks more often or another shape, or no longer offers something the app uses. wyco compares at the start and when a stopped source starts again ([escalation.ts:73](../apps/daemon/src/gate/escalation.ts#L73)). Nothing in the table above happens any more. A source that changes its tools while it runs is not noticed until it starts again.

### T2. Components had fixed names in some places and free names in others (fixed)

Revisions, slots and the trace accepted any component name. The manifest, sessions, the compiler, the comparison and the supervisor knew only `view` and `watcher`: about 100 lines in 14 files. The supervisor allowed one program per app ([supervisor.ts](../apps/daemon/src/units/supervisor.ts)).

When this was written, M8 was to add `allowed_state` to every component, and M8.5 to allow several of each. Each feature added before the change would make the change bigger.

**Decided at first:** the fixed names stay. An application has at most one view and one program, and one that needs more contains other applications, whose parts get longer names such as `nas/view`.

**Since 2026-12-29** the names are gone. A view and a program are two units, each with a manifest, a version and a slot of its own. One that needs the other lists it like any capability. See [remodel.md](remodel.md).

### T3. An app listed its capabilities twice (fixed)

The app had grants, and each component repeated the names it might use. The tier belongs to the grant, so a view can't have `count` while the program has `full`. A grant that no component used was accepted, and still counted when wyco decided whether to ask.

**Options**
* Move grants into the components, and work out the app's total from them.
* Keep both, and refuse grants that nothing uses.

**Decided:** neither. The application keeps the grants, and each grant lists the components that use it, at least one. See [design.md](design.md), M7.5.

**Now** that is how it works. Apps saved in the old form are converted each time they are read (`saved-manifest.ts`, deleted since), and their files stay as they are. A grant that such an app never used is dropped, and you have to allow the app again (T1).

**Since 2026-12-29** a unit has one list, `uses`, and there are no parts to name. A view and its program may now have different tiers, and nothing is converted any more.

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

**Since 2026-12-29** one rule decides for both ([difc.ts:30](../apps/daemon/src/gate/difc.ts#L30)). It treats an agent as if it could read everything. You type the name before every `destructive` call, also by an app, and click for the others. Before, an app that could read both `sensitive` and `untrusted` data made you type for `external` calls too.

**Since 2027-01-01** `tainted` and `always` take the place of `mutating` and `destructive`, and a source can say `never`. You can choose something else for what agents do themselves, and there is a limit of 20 calls a minute for what you let them do.

### T5. Two ways of asking you

| | Request | Waiting update |
| --- | --- | --- |
| About | One call or props update | What an app may do from now on |
| Kept | In memory, 10 minutes | On disk, until you decide |
| Tied to what you saw by | The stored input | A digest |
| Code | ([approvals.ts:81](../apps/daemon/src/gate/approvals.ts#L81)) | ([gate.ts:1149](../apps/daemon/src/gate/gate.ts#L1149)) |

M8 adds questions of both kinds: whether saved data is private, whether to delete it. M10 needs a request that outlives 10 minutes and a restart.

**I would** keep both and make the difference a rule: a question about *one act* is a request, and one about *what is allowed from now on* is durable. One detail to fix: for an app's call, the request status `running` really means "allowed, not used yet" ([approvals.ts:251](../apps/daemon/src/gate/approvals.ts#L251)).

### T6. `lifecycle` answers two questions at once

It says both whether an app is installed and whether its program runs. The gate and the supervisor both write it ([gate.ts:744](../apps/daemon/src/gate/gate.ts#L744)) ([supervisor.ts](../apps/daemon/src/units/supervisor.ts)). Each question already has a better answer: the slot, and `isRunning`. The shell doesn't read it. Planning always reports `planned`, even for an installed app ([gate.ts:1096](../apps/daemon/src/gate/gate.ts#L1096)).

Similarly, `meta.json` keeps a second copy of the approved manifest that is read only to offer apps from before M7 to you again ([gate.ts:493](../apps/daemon/src/gate/gate.ts#L493)).

**I would** remove both, and tell agents `installed`, `waiting` and `running` separately.

**Since 2026-12-29** the second copy is gone, with the code for apps from before M7. `lifecycle` is still there, but planning no longer says `planned` for a unit that is installed, and agents only see `approved` for a unit that can read private data.

### T7. The tier rule is written three times

Once for values ([projector.ts:68](../apps/daemon/src/gate/projector.ts#L68)), once for types ([projector.ts:227](../apps/daemon/src/gate/projector.ts#L227)), once for the approval screen ([describe.ts:43](../apps/web-ui/src/describe.ts#L43)). The first two disagree on less common shapes. **Tried:**

| Output | Value passed on | Type the agent sees |
| --- | --- | --- |
| A list that may be null | The chosen fields | An empty object |
| An object or null | The chosen fields | An empty object |
| An object that is null | Left out | Required |
| A list of lists | A list of empty objects | The chosen fields |

Nothing leaks: the value is what counts, and it never holds more than the tier. But an agent can't write a working view for these. Other MCP servers are the likeliest to have such outputs.

**Since 2026-12-28** the types of the first three rows name the chosen fields, and say that a part which can be null may be missing. Null stays null where it is the whole answer or an item of a list. It used to be an empty object, whatever the type said. A list of lists gets the chosen fields, and a part that has none of them may be missing. **Tried** with 116,000 random answers and schemas: each result fits its type, and nothing else is passed on. An app also no longer gets an answer whose kinds of values don't fit the approved schema ([validator.ts:107](../apps/daemon/src/gate/validator.ts#L107)). Before, a view could get something else than its types said.

**I would** put one version in `packages/core`, with one set of examples that all three must pass.

### T8. The daemon and the shell share no types

The shell retypes about ten of the daemon's answers by hand ([api.ts:42](../apps/web-ui/src/api.ts#L42)). The largest, the list of apps, has no type in the daemon either ([http/unit-routes.ts](../apps/daemon/src/http/unit-routes.ts)). A renamed field would compile and fail in the browser.

One link is hidden: the daemon writes the reasons for asking as English sentences ([escalation.ts:97](../apps/daemon/src/gate/escalation.ts#L97)), and the shell filters them by their wording ([ReviewPanel.tsx:39](../apps/web-ui/src/components/ReviewPanel.tsx#L39)).

**I would** make reasons into data, such as `{ kind: "wider_tier", capability, from, to }`, and let the shell word them. Then move the answer types to a place both can import.

### T9. `gate.ts` is where everything meets

It is more a matter of size than of tangle. The rules already sit in small files that know nothing of the gate. What is left in `gate.ts` falls into three parts that share little:

| Part | Holds |
| --- | --- |
| Apps | Drafts, updates, decisions, slots, props |
| Calls | Sessions, app calls, agent calls, confirmations |
| History | The trace, past updates, where access came from |

The gate also works without a store, through separate branches that invent an installation ([gate.ts:682](../apps/daemon/src/gate/gate.ts#L682)). The real daemon always has a store, so only tests use them.

The files are in folders now, and `index.ts` only starts the daemon. **Calls have a file of their own** since 2026-12-30 ([remodel.md](remodel.md#splitting-the-gate)). Units and history are still together, and since the gate now only keeps units, its name no longer says what it does.

### T10. Two ways of announcing a change

`slots$` and `programChanges$` are observables. Props, results, requests, notifications and program output are sets of callbacks. `/events/sse` joins six of them by hand ([http/shell-routes.ts:49](../apps/daemon/src/http/shell-routes.ts#L49)).

**I would** use observables for all of them. It fits the direction you chose for slots and for calls.

### T11. The history couldn't say "the user"

**Done on 2026-12-26.** An actor was `agent` or `app`, so an app you approved was recorded as approving itself, and props you changed as changed by an agent.

Now there are four ([core/consent.ts:76](../packages/core/src/consent.ts#L76)): the agent or app that made a call, `user` for what you decide, and `policy` where wyco followed its own rules without asking you. `requested_by` keeps who had asked. A revision remembers who sent it, so that is known after a restart too. Your credential is what makes you the user ([http/auth.ts:16](../apps/daemon/src/http/auth.ts#L16)); the name an agent gives itself proves nothing.

Older records are kept as they were written, so they still name the app or the agent.

### T12. Three default tiers (fixed)

A manifest that named no tier got `full`, an agent's own call the first one listed, and the shell's page of sources shows the last one listed first. So a manifest that said nothing asked for the most.

**Now** a missing tier is refused if there is more than one, and the answer says what each one shows ([tiers.ts:21](../apps/daemon/src/gate/tiers.ts#L21)). That goes for manifests and for an agent's own calls. A capability with a single tier needs no name. Such calls are the only ones that agents get as tools of their own, because those have no place to name a tier. The page of sources still picks one, but only to decide what it shows first.

### T13. One thing with several names, one name for several things

| Thing | Called |
| --- | --- |
| The background part of an app | watcher, program, worker, background |
| A new version | revision, update, version |
| Where capabilities come from | source, server |

| Name | Means |
| --- | --- |
| `session_id` | A component's permission to make calls. Also a label that agents choose for themselves ([http/call-routes.ts:11](../apps/daemon/src/http/call-routes.ts#L11)) |
| `sources` | MCP servers, an app's source code, and where a signal came from |
| `awaiting_approval` | An update that waits, and a call that waits |

**I would** settle on *program*, *revision* and *source*, and rename the agent's `session_id` to `agent_label`. `watcher` is also a key in manifests, so it goes with T2.

**Since 2026-12-29** `watcher` is gone from the code. A manifest says that a unit runs in the `background`, and texts say "program" or "background". The shell still speaks of apps where it means units ([remodel.md](remodel.md#still-open), question 15).

### T14. Errors come in four forms

`{status, code, message}` from the gate, `{code, error}` and `{error}` from routes, and `{ok: false, diagnostics}` from building. The shell often shows the raw answer because it doesn't know which one it has.

How much is told also differs: a stream passes on the source's own error text to the app, and a single call doesn't ([supervisor.ts](../apps/daemon/src/units/supervisor.ts)).

**I would** use one form for all routes, with T8.

## 10. Things nothing uses

One is left: **status frames** ([compiler.ts:174](../apps/daemon/src/build/compiler.ts#L174)) ([compiler.ts:251](../apps/daemon/src/build/compiler.ts#L251)). The daemon and the shell send them, and both runtimes ignore them, so a view can't tell that it is waiting for you. A view that could show "waiting for you" would be better than one that seems stuck, so I would connect them rather than remove them.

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

1. ~~**F1 to F5.** Small, and each one is a promise wyco makes today.~~ Done. In §8, the smaller faults found on 2026-12-28 are left.
2. ~~**T9, moving files only.** Everything after it is easier to review.~~ Done. The calls are out of `gate.ts` too, and the history is left.
3. ~~**T3.** One list of access.~~ Done, and T2 with the units of the [remodel](remodel.md).
4. ~~**T1.** It shapes what M8 has to store.~~ Done.
5. ~~**T11 and T12.**~~ Done.
6. **M8.** Part of 1.0 since 2026-12-27.

T5 needs only a decision. The rest can wait until something touches them.

### Questions only you can answer

1. ~~Should a source that changes what a capability means need your approval again? (T1)~~ Yes, and the app waits until you decide.
2. ~~Should different parts of an app be able to have different tiers? (T3)~~ Not within one app. In a combined one, each inner app has its own grants.
3. ~~Should a `destructive` call from an app be typed, as it is for an agent? (T4)~~ Yes, since 2026-12-29.
4. Should agents have a rate limit? (T4)
5. ~~Is `wyco wrap` still part of the plan? (§7)~~ Yes, for 1.0, after a milder `wyco connect` that leaves the agent's own tools alone.
