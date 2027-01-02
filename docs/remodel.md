# Remodel: units, environments and runs

> **Status:** from discussions between 2026-12-28 and 2027-01-01. All three steps are built and measured: the [one rule](#labels-and-questions) for when a call asks, [the switch](#the-switch-built) from apps to units, [inputs](#inputs-built) for background units, and [messages and calls by agents](#messages-and-calls-by-agents-built). So are a choice for each unit of [what wyco asks about](#what-wyco-asks-about-built), [edits and trying a view](#edits-and-trying-a-view-built) for agents, [control of a device](#control-of-a-device-built), [agents that switch programs](#agents-that-switch-programs-built), [`asks_when` instead of `effect`](#after-the-switch-asks_when-replaces-effect-built), [the table for agents](#what-agents-may-do-without-asking-built), [drafts](#drafts-built), and [approval by lines](#approval-by-lines-built). One check is left for the user: whether they understand the approval of a real app [without help](#when-to-stop-and-talk). Where this document says "today", it means wyco before that, and line numbers are from commit `e8d7569`. [design.md](design.md) describes units in sections 1 to 6, and still plans M8 to M10 with apps.

wyco ties programs to apps. A background program can't exist, be approved or be used without one, and a view and a program describe themselves in different ways. This document describes a smaller model that replaces both, and says what it would change.

**Tried** marks something I ran against the built daemon, with throwaway scripts. Everything else is reasoning.

* [Three questions](#three-questions)
* [The model](#the-model)
* [The manifest](#the-manifest)
* [Composition](#composition)
* [Labels and questions](#labels-and-questions)
* [Approval](#approval)
* [Files](#files)
* [Things that apps share](#things-that-apps-share)
* [Runs](#runs)
* [Agents and disclosure](#agents-and-disclosure)
* [Administrative mode](#administrative-mode)
* [What it replaces](#what-it-replaces)
* [What was tried](#what-was-tried)
* [Considered and dropped](#considered-and-dropped)
* [Still open](#still-open)
* [How to tell that it worked](#how-to-tell-that-it-worked)
* [When to stop and talk](#when-to-stop-and-talk)
* [Step 1, measured](#step-1-measured)
* [Before step 2, measured](#before-step-2-measured)
* [Step 2, planned](#step-2-planned)
* [The switch, built](#the-switch-built)
* [What wyco asks about, built](#what-wyco-asks-about-built)
* [Edits and trying a view, built](#edits-and-trying-a-view-built)
* [Inputs, built](#inputs-built)
* [Splitting the gate](#splitting-the-gate)
* [Messages and calls by agents, built](#messages-and-calls-by-agents-built)
* [Control of a device, built](#control-of-a-device-built)
* [Agents that switch programs, built](#agents-that-switch-programs-built)
* [After the switch: `asks_when` replaces `effect`, built](#after-the-switch-asks_when-replaces-effect-built)
* [What agents may do without asking, built](#what-agents-may-do-without-asking-built)
* [Drafts, built](#drafts-built)
* [Where the ideas come from](#where-the-ideas-come-from)

## Three questions

wyco asks the user about a call if the answer to any of these is yes. The rest of this document is detail on top of them.

| Question | About the caller | About the call |
| --- | --- | --- |
| **Could something be steering this?** | It can read text from outside | It is `mutating` |
| **Could private data leave?** | It holds private data | It is `external`, or its result goes to an agent |
| **Does it always want a yes?** | Doesn't matter | It is `destructive` |

* **An agent is a caller like any other,** for which the first two answers about the caller are always assumed to be yes.
* **`asks_when` renames the last column** once it [replaces `effect`](#after-the-switch-asks_when-replaces-effect-built): whatever acts is an `action`, `mutating` becomes `tainted`, `destructive` becomes `always`, and `never` is new.
* **For a view, the second question holds only in the window that `pnpm shell:open` opens.** In any other, the code of a view can reach the internet around wyco, and the shell says so.
* **The user can waive a question,** for [a unit](#what-wyco-asks-about-built) or, for a while, [for agents](#what-agents-may-do-without-asking-built). That changes no label and no answer. It only means that wyco goes on without asking.

A new feature that fits none of the three is a new kind of risk, or not needed.

## The model

Everything is a capability: a name with an input, an output over time, labels and an effect. A unit is code that is given some capabilities and becomes one itself.

| Term | Meaning |
| --- | --- |
| **Capability** | Something that can be called. A source's tool, a file and a unit all look the same from outside. |
| **Unit** | Code plus a manifest. A view is a unit that runs on the user's screen. |
| **Environment** | The record of what the names in a manifest meant when the user approved them. |
| **Run** | One execution of a unit, as an instance is of a class. A view runs while it is open. |

So an app is a unit that shows others, a watcher is one that runs in the background, and a file is one that wyco provides. Sending a notification is a capability. A schedule is none of these: it is something that starts a run.

**Rules**

1. **Nothing by default.** Code reaches only what its manifest lists. The manifest defines the agent's programming environment. The build and the daemon enforce it.
2. **Access flows down and only narrows.** A unit inside another gets at most what the outer one has.
3. **Labels follow the data and only grow.** An output carries the labels of everything that could flow into it, and an input those of the run that gives it.
4. **Meaning is pinned.** The user approves what the names meant at that moment. A changed meaning pauses the unit.
5. **Every run has a caller:** the user, an agent, a schedule or another run.

### Why change

The Environment ended up at the right level. Each one belongs to a single component, doesn't name its app, and is shared by components with equal needs ([environments.ts](../apps/daemon/src/gate/environments.ts)). The manifest, the approval, the revision and the lifecycle are one level higher, at the app.

| Drift | Since |
| --- | --- |
| Components have the fixed names `view` and `watcher` | First version, 2026-12-21 |
| Interfaces are split: a capability has an input and an output, a view only props, a watcher only an output | 2026-12-21 and 22 |
| What a program sends isn't a capability. It has its own module (`@wyco/app`), its own permission and its own checks | 2026-12-21 |
| Only the user can start a program, and nothing can schedule one | Never built |
| The plan for freely named components became "one view and one program at most", with apps inside apps | 2026-12-26 |

The idea itself is as old as the design: callable programs with an input are open question 5 in [design.md, §8](design.md#8-deferred-open-questions-post-v1).

## The manifest

This is the form that [step 1](#step-1-measured) measured. Its schema, with an explanation of each key, is in [forms.ts](../packages/evals/src/manifests/forms.ts). The older forms that it was compared with are only in the history of the repository, up to commit `fb0b1bc`.

```json
{
  "units": {
    "home-dashboard": {
      "purpose": "Shares that are nearly full, and the fan",
      "runs": "screen",
      "uses": {
        "nas.shares.list": { "tier": "metadata_only" },
        "nas.fan.setTargetTemp": { "confirm": "per_invocation", "optional": true },
        "hot-shares": { "optional": true },
        "limits": { "tier": "write" }
      }
    },
    "limits": { "purpose": "When a share counts as nearly full", "file": { "type": "number" } }
  }
}
```

```ts
// hot-shares: a unit that others can use
export default ({ min }: Input) =>
  sharesList().pipe(map((shares) => shares.filter((s) => s.usedPct >= min)));
```

* **One interface for all.** Every unit has an input and an output. For a view, the input is what is called props today.
* **Long-lived or not is part of the interface.** A unit that transforms data once and one that watches for weeks differ only in how many values come back (`request` or `stream`).
* **`optional` marks what the unit can do without** (changed 2027-01-01). If the user turns it off, the code gets `undefined`. The generated type says so, so the build makes the agent handle that case, and a view can hide the button. The measured form had it the other way round, with a list of what is `required`. [Why it changed](#approval-by-lines-built).
* **`uses` replaces `used_by`.** Each unit has a manifest of its own, so nobody has to say which part uses what.
* **An app is a view that shows others** (decided 2026-12-28). It has no access of its own. Combining two apps means adding one such unit.
* **An answer lists only the units that are new or changed.** The others stay as they are.
* **`confirm` is only for calls that change something** (decided 2026-12-29). Whether sending private data asks is wyco's decision.

**Two additions that step 1 didn't measure** (2026-12-29):

```json
"phone-alert": {
  "uses": { "push.send": { "input_constraints": { "properties": { "to": { "const": "my-phone" } } } } }
},
"hot-share-count": {
  "output": { "shape": "request", "schema": { "type": "integer" }, "for_agent": true }
}
```

* **`input_constraints`** is in today's manifest ([manifest.ts:40](../packages/core/src/manifest.ts#L40)) and was left out of the measured form. Without it, an approval can only say "to anyone". Agents get it wrong in [a way that breaks the app](#before-step-2-measured), so wyco has to refuse a limit that no call could meet.
* **`for_agent`** asks that agents may receive this output without a question each time ([Agents and disclosure](#agents-and-disclosure)). wyco can't work it out, because an output may be meant only for other units.

## Composition

A unit uses another one like any capability. There is no second concept for combining them, and no pipes: what connects units is ordinary code.

```
Home dashboard
  nas.shares.list
  nas.fan.setTargetTemp
  Hot shares
    nas.shares.list
```

* **Depth narrows, siblings add up.** An inner unit is held to its own limits and to those of the outer one. Two units side by side each need their own part, and the outer grant covers both.
* **Having access isn't calling it.** The dashboard's grant covers everything that it reaches through `hot-shares`. Its own code can call only what its manifest lists.
* **The smaller of two grants.** A unit that was approved by itself gets, inside another, only what both grants allow. If it needs more later, the outer unit doesn't get that until the user allows it there too.
* **No looking upwards.** An inner unit doesn't see what the outer one has. It sees what it lists, if the outer one has it.
* **No replacing.** A unit can't offer its own version of a name to the units inside it. Otherwise "NAS shares" in an approval might not be the user's NAS. Only wyco swaps something, as in the preview with sample data.

## Labels and questions

Whether a call asks the user depends today on everything that the whole app can read, in any of its parts. In this model it depends on the path: what the unit itself can read, and what its caller gives it.

**One rule for every caller.** A call asks if

* private data could leave the computer,
* text from outside could cause a change,
* or it is destructive.

The user clicks to allow it, and types the name only if it is destructive (decided 2026-12-29).

An agent needs no rules of its own. It may have read anything and may hold private data. It is also outside itself, so giving it a result is sending data to it. Until 2026-12-29 there were two sets of rules, one for agents and one for apps. Now there is one ([difc.ts:31](../apps/daemon/src/gate/difc.ts#L31)). **Tried** before: it asks exactly when they did, in all 224 combinations of labels, effect and caller. Only how it asks changed. An app that can read both private data and outside text used to make the user type the name before it sent something, and now a click is enough. A destructive call by an app used to take a click, and now takes typing.

**Labels follow the data** (the user's idea, 2026-12-29): down with inputs and up with outputs. A path is open until the unit or its caller holds private data. From then on, sending asks.

```
Home dashboard        shows both, reads neither
  Hot shares          reads the NAS                         private
    Phone alert       gets its input from Hot shares        sending asks
  Weather             sends to the internet                 open
```

* **Units side by side don't affect each other,** as long as the dashboard only shows them. As one app, every forecast would ask.
* **If the dashboard's own code reads Hot shares,** the dashboard is private too, and so is whatever it gives an input to, such as the weather unit. It should be, because the data could leave there.
* **A label belongs to the run, not to the unit.** The same unit is open for one caller, and asks for another that holds private data. Each caller of a unit with an input has a run of its own, so they don't mix.
* **A unit without an input stays open.** Only the moment when it starts could tell anything. So wyco starts it together with the outer run, and not when the outer code first uses it.
* **"Can read", not "has read".** wyco can't follow a value inside a unit, so what the unit may read counts from the start. Only its input can add a label, and that is known when the run starts. This is why the approval can list every question in advance.
* **Each label names its source.** "Private" alone can't say whose data would leave, or what declining a line takes away.
* **Outside text flows the same way.** It makes changes ask, and not sending.
* **Declining a line removes its labels** at the source.
* Agents have to be told to keep such parts in separate units.

**The rule is worked out for the whole, never taken from the parts.** Reading the NAS asks nothing and sending to the web asks nothing, but a unit that does both has to ask before it sends. **Tried.**

**What the user types needs no declaration.** Only what can leave a view matters, and there are three ways out: its output, a file it saves, and a call that sends something. All three are in the manifest already, and wyco knows which units run on the user's screen. So it can work out one line for the approval:

```
Market desk
  Send what you type to Finnhub                  [Allow] [Ask each time] [Never]
```

* The user allows this once. Asking for every ticker would be unbearable, and sending it is what the app is for.
* A file remembers that it holds what the user typed. A unit that wants to send it on gets such a line too.
* It covers only what the user typed. Every other private source needs [a line of its own](#allowing-a-path).
* What an agent types is a source as well, and has its own line.
* It replaces the choice between "Private" and "Not private" for a whole app, which M8 plans, and it names the destination.

## Approval

The path stays as it is: plan, build, decide, activate. Each unit is approved, also if another unit has the same environment.

**Built** on 2027-01-01, in [this form](#approval-by-lines-built):

```
Home dashboard
  Change the fan's target temperature            [on]
  See NAS share names and usage
Hot shares
  Covered above (1)
                                    [Not now] [Decline] [Allow]
```

* **All at once, and by line where there is a choice.** What an outer line covers isn't shown again below.
* **Turning off something optional** leaves the unit running without it.
* **Declining because of something required** stops the unit. The agent hears which line it was, and can send a version without it.
* **The lines affect each other.** If the user approves both the NAS and the internet, there is a path between them, with [a line of its own](#allowing-a-path). With only one of them there isn't. The menu has to update with each choice, and the approval has to be tied to exactly that choice, as it is tied to a digest today.
* **"Approve all" becomes a habit.** So whatever changes or sends something comes first, and for data from a private source it chooses "Ask each time" and never "Allow". What the user types is different: they decide each time what to type, so there it chooses "Allow".
* **Access is yes or no at first.** Choosing a narrower access level in the menu would break code that was written for the wider one.

### Allowing a path

wyco knows every question in advance, so the user can also answer it in advance. Otherwise a warning that a background unit sends to the user's phone would wait until they are back at the screen.

```
Phone alert                                      runs in the background
  See NAS share names and usage                  [Approve]
  Send one number, "count", to Pushover,         [Allow] [Ask each time] [Never]
    only to "my-phone"
```

* **The line names the worst case.** This unit knows the NAS only through another one that returns a number, so a number is all it can send from there. If text can get through, the line says so.
* **The recipient has to be fixed** in the manifest. Otherwise the line says "to anyone".
* **It appears where the path closes.** If Portfolio reads the user's holdings and gives them to Quotes, which asks Finnhub, the line belongs to Portfolio. Other callers of Quotes aren't affected.
* **The label stays on the data.** Only this path is open, and the user can close it again.
* **"Ask each time" is the default** for data from a private source. So every existing test of consent still holds unless the user chooses otherwise. Destructive calls never offer "Allow". Since 2026-12-29 the user can switch these questions off too, for [a whole unit](#what-wyco-asks-about-built).
* **The question shows what would be sent.** In the evaluation of `agent-capacitor`, 4 of 10 mails named who was paid, although only the total was asked for.

## Files

A file is a unit that wyco provides (the user's idea, 2026-12-29). Its manifest gives a purpose and a shape, and has no code. Code that uses it gets a handle:

```ts
import { tickers } from "@wyco/units";

tickers.read();                 // Observable<string[]>
await tickers.write(["SPY"]);   // only at the level "write"
```

* **Access is a level, as with any capability.** `read` gives `{ read }`, and `write` gives `{ read, write }`. A unit can't save something that it can't show.
* **The handle is only in the generated code.** An output is plain data, which wyco can check and label. A function isn't. For wyco, reading and writing stay two calls.
* **Sharing is granting.** Two units share a file if both list it. One can have it only for reading.
* **A file carries the labels of everything its writers could read or be given by a caller,** and keeps them if a writer is removed. Otherwise a file would be a way around the labels, from one unit to the one beside it. If a new writer adds a label, the units that read the file pause until the user agrees.
* **Saving asks nothing,** because nothing leaves wyco.
* **A new shape is an edit or a different file.** The file states its own shape, so no unit has to be the one that creates it.
* **Names, not places.** `tickers` is a name in wyco's store and never a path on the user's disk, so there is nothing to escape from with `../`.
* **Following and editing.** A view has to see new values as they are saved. An edit has to notice that someone else saved in the meantime, and run again on the newer value. M8 has already worked out both.

**Other files fit the same tree,** and can wait:

| What | Who owns it | What agents see |
| --- | --- | --- |
| Icons and fonts that wyco provides | wyco | Everything |
| Files that belong to a unit | That version of the unit | Everything |
| The user's documents and photos | The user | Only that a unit may use some |

* **The user's own files.** A unit asks for a name such as `document`, and the user chooses which real file is behind it. The unit never learns the file's name.
* **Fonts.** The sandbox blocks the normal way to embed a font in CSS ([view.ts:117](../packages/core/src/view.ts#L117)). Loading one from bytes in the code works, and so do embedded images. **Tried** in Chrome.
* **MCP resources.** MCP has addresses for things that can be listed and read, besides its tools. wyco asks sources only for their tools ([mcp-client.ts:200](../apps/daemon/src/sources/mcp-client.ts#L200)).

## Things that apps share

The user's idea, 2026-12-30. Control of a device is [built](#control-of-a-device-built) since, and files are not.

A saved file, a light strip and a font pack have something in common: several apps use them, and they outlast any run. That is a **resource**. They differ in what happens if two apps use one at the same time:

| Resource | At the same time |
| --- | --- |
| Fonts and icons | Everyone reads and nobody writes, so nothing can clash. |
| A file | Several can write. The later one hears about it, and makes its change again on the newer value ([Files](#files)). |
| A device, such as the light | One app at a time may change it. |

**It is a word for this document, and not for the manifest.** A file stays under `units` there, because agents did better with that form ([third measurement](#third-measurement)). A device is a source, as it is today.

**One command after the other is the source's job.** Only the source knows what its device can take at once. The lighting source queues its commands. The one for the TV doesn't yet.

### Control

**Built** on 2026-12-30, and changed the day after, when the user had tried it. This is the plan as it was. [Control of a device, built](#control-of-a-device-built) says how it is now: the first app has the light and not the newest, wyco asks the user, and no unit lists `lighting.control`. What was `control()` is `takeControl()` since [reading and starting](#reading-and-starting-built) are separate.

What was missing is control for a while, over many calls. Two apps that each send a pattern to the light overwrite each other every second, for as long as both run. The lighting source stops its own moving scenes when another command arrives, but it can't stop an app. It gets the name of the tool and the input, and never hears who calls. Only wyco knows both sides, so wyco has to keep track.

```ts
import { control } from "@wyco/lighting";

control().pipe(switchMap((mine) => (mine ? pattern$ : NEVER)));
```

* **Being in control is a stream.** Listening asks for control, and leaving gives it back. A run that crashes, is closed or is updated ends, and its control with it. So nothing can stay locked.
* **The manifest needs no new word.** `lighting.control` is one more entry in `uses`, and the approval says "Can take over the light".
* **The source says that it has one holder,** or the user does in `wyco.yaml`, for a source that someone else made. wyco then adds `control` to what the source offers. A source with several lights takes which one as the input.
* **The holder is the open view, or the program that all share.** A run that works for a view uses the view's control, as its questions appear there too.
* **An app that loses control hears `false`.** Until it hears `true` again, its calls that change the device are refused, so a pattern that goes on by mistake does no harm.

**The newest takes over.** Apps can't set a priority, because every agent would write "high".

* **For a while.** An app that takes control and leaves gives it back to the one before. A red flash for a full disk interrupts the colors that follow the CPU, and then they go on.
* **For good.** A single command from an app that never asked for control ends the control of the one that has it. If the user presses "warm", it stays warm. The lighting source treats its own scenes this way already.
* **Nobody waits for control,** so two apps can't block each other over the light and the TV.
* **The user has the last word.** The shell shows who is in control, and lets the user keep the device for themselves. An earlier idea was to mark one app with "never interrupt this one". It was dropped, because the user would have to decide that in advance, and two such apps would need another rule.

**To find out**

* **Can private data leave through a device?** An app that reads the NAS could leave a trace in the color of the light, and an app with internet access could read it there. For a file, wyco knows everyone who may write to it. A device may need the same ([question 7](#still-open)).
* **What does the light show after the flash, if nobody was in control before?** What it showed before the flash. The source saves and restores that, because only it knows all that this takes. **Built.**
* **Does the TV need control?** Its source only has single commands, and none that go on by themselves.

## Runs

* **Units depend on units.** That is in the manifest, it is fixed, and it is what the user approves.
* **Runs belong to runs.** When a caller ends, what it started ends too. Nobody declares that.
* **Who can start one.** The user, another run, a schedule, and an agent. wyco asks before an agent starts one, unless [administrative mode](#administrative-mode) is on. Today only the user can start a program.
* **One caller for each run of a unit with an input.** If two callers fed the same run, the private input of one could reach the other.
* **Without an input there is one run for all** (decided 2026-12-28). Using such a unit joins the run that is there, so a window can follow a program that already runs. There is no input that could reach another caller.
* **A background run has nobody waiting for its output,** unless another unit follows it. It can also save to a file, and others read that.
* **A question only makes a call take longer.** Today a program can't wait for the user, so its call fails ([gate.ts](../apps/daemon/src/gate/gate.ts)). That exception should go.
* **One question at a time for each run.** The others wait behind it, and the shell shows how many. These questions have to last longer than today's 10 minutes ([approvals.ts:15](../apps/daemon/src/gate/approvals.ts#L15)).
* **The background needs no rules of its own.** "Ask each time" means that the question waits in the inbox, and the approval says that such a message may come late.
* **Schedules are kept outside the unit** (2026-12-29). wyco stores the unit, its input and when it is due, so a unit can be scheduled without changing it. A run that was missed happens once, late. A timer in the code starts over with every restart, so one of 24 hours might never fire.
* **A notification can have a key.** One with the same key updates the earlier message instead of adding another.
* **A process for each run is cheap enough.** Deno took 11 ms to the first value, and each of ten processes used about 12 MB of its own. **Tried** with a small RxJS program.

## Agents and disclosure

| An agent wants to | What happens |
| --- | --- |
| Show the user something private | It runs, and only the user sees the result |
| Receive it | The user sees the exact value and decides, unless it is marked `for_agent` |
| Change something | It asks |
| Start or schedule a unit that the user has approved | It asks, unless [administrative mode](#administrative-mode) is on |

**There are two ways to give an agent data.** A disclosure is one event: the user looks at one value and hands it over. `for_agent` (the user's idea, 2026-12-29) is a standing permission, so it also covers results that don't exist yet.

```
Claude asks for "Hot share count"
  It gets one number:  3                         [Once] [Always] [No]
```

"Always" sets the mark. It can be in two places:

| Where | Who decides | What may be in it |
| --- | --- | --- |
| **An access level of a capability,** such as "count only" | The user, in the source's settings. A source can only suggest it. | Anything, because wyco cuts the data itself |
| **The output of a unit** | The agent asks for it in the manifest, and the user approves it | Only numbers, yes or no, and fixed choices, because the agent's code fills it |

* **It matters only for direct access.** An agent receives something only when it asks. Units and views get data from each other and never need the mark.
* **Results can wait.** A unit runs at night and the agent asks in the morning. With the mark, wyco keeps the latest result and hands it over.
* **It covers what the agent receives, not what a call does.** The setting `agent_access: { allow_tiers }` skipped both questions, and [is gone](#what-agents-may-do-without-asking-built).
* **The agent often picks the input.** "How many mails contain this word?" gives a harmless number, but asked often enough it tells a lot. So the input has to be fixed or limited, or the approval warns about it.
* **"No" and a failure look the same to the agent.** Otherwise a unit could tell it something by failing. **Built** for calls of units that can read private data, [and what else would tell it something](#messages-and-calls-by-agents-built).
* **An agent is never cleared.** wyco can't see what it remembers. That is why M6.5 removed clearing for agents. A unit's inputs and outputs all pass through wyco, so a path between units can be opened. What the user can do for agents is [waive questions](#what-agents-may-do-without-asking-built) for a while.
* **What an agent has received can't be taken back,** and wyco doesn't control where it goes from there.

**Where the user sets this**

1. **Source settings** say what is private, comes from outside or is destructive.
2. **The manifest** says what a unit needs. An agent can only ask there.
3. **One list in the shell** shows everything that the user allowed, and can undo it.

## Administrative mode

**The first part is [built](#agents-that-switch-programs-built):** agents can start and stop approved programs, and a plain switch saves the question. The character, schedules and the rest of the table come later.

An agent may start and schedule runs by itself while the user allows it. The user turns this on in the shell, for a time they choose. A small pixel character sits in a corner of the shell, and wears a hat for as long as it lasts. It is wyco's own character and not the mascot of an agent, since several agents can use wyco.

```
No hat     Activate administrative mode    [15 minutes] [1 hour] [Until wyco stops]
Hat on     47 minutes left                 [Stop]
```

The limits below are suggestions.

| With the hat, an agent can | Always up to the user |
| --- | --- |
| Start, stop and schedule units that the user has approved | Approving a unit, or giving one more access |
| Put notifications in the inbox | Confirming a call that asks |
| Set up watchers, which notify the user when something happens | Releasing private data to an agent |
| Change and remove what an agent set up | Turning the mode on, and wyco's settings |

* **It saves questions and adds no access.** Without the hat, an agent can suggest the same things, and wyco asks about each. So the hat is one more entry in the list of what the user allowed, with an end: "Agents may start, schedule and notify".
* **It waives none of the [three questions](#three-questions).** That is the [table for agents](#what-agents-may-do-without-asking-built), whose warning looks different, so that the character never stands for danger.
* **An input from the agent still counts.** If it gives a unit something that would be sent or cause a change, that asks, unless a line covers what the agent types.
* **What was set up goes on.** When the hat comes off, the shell lists what was set up meanwhile, to keep or remove. One look at the end replaces a question for each.
* **The hat can't be faked.** Only the shell draws it, in a place that no view can reach. A view can still draw the same character inside its own tile.
* **The worst case stays small.** Something that an agent reads may steer it. With the hat it could then run approved units at the wrong time or fill the inbox, but reach nothing new. The number of runs and notifications needs a limit.
* **Receiving private data is separate.** `for_agent` decides that, and the hat doesn't change it. An agent that has both can act on what it reads.
* **The history says** what was done while the mode was on.

**A watcher notifies the user.** It is a unit that runs in the background, looks out for something, and puts a message in the inbox. The agent only sets it up and doesn't have to be running when something happens. So the word "watcher" stays for this use of a unit, though not as a kind of its own.

**Waking an agent is left for later.** It would tell the agent something about the user's data, even without a value. An agent is one more way out, so what it is told would have to be marked `for_agent`. wyco also has no way to reach an agent: it only answers when one asks.

**What is missing today**

* **wyco can't tell agents apart.** They share one token and choose their own names ([auth.ts:16](../apps/daemon/src/http/auth.ts#L16)), so the mode and `for_agent` would count for every agent that is connected, whether its model runs here or in the cloud. To allow something for one, each needs a token of its own.
* **An agent with access to the user's files** could read the shell's token and turn the mode on by itself. That is the limit that wyco already states: it only governs what goes through it.

## What it replaces

| Today or planned | Becomes |
| --- | --- |
| `view`, `watcher` and `app` as kinds | Units that run on the screen or in the background |
| `used_by`, `allowed_streams`, `@wyco/app` | The tree of units |
| `props_schema`, and `output_schema` only for programs | One input and one output for every unit |
| Two sets of rules, for agents and for apps, and the second looks at everything an app can read | [One rule](#labels-and-questions) for each path |
| `agent_access: { allow_tiers }` | [What agents may do without asking](#what-agents-may-do-without-asking-built). **Built.** Later also `for_agent` on an access level |
| Planned: "Let agents read private data without asking" and "Don't ask again for this tool" ([design.md](design.md#6-fewer-questions-from-agents)) | Entries in the one list of what the user allowed |
| `notify`, which programs get without listing it | A capability like any other: `core.notify`. **Built.** |
| M8: a `state` section owned by an app | [Files](#files), which are units |
| M8: "Private" or "Not private" for an app | One line in the approval |
| M8.5: apps inside apps, connected through shared state | Units that use units, and files that both may use |

**What stays:** the gate, access levels, saved environments, revisions, pausing, the audit log, and when a call by an agent asks. From M8, the hard parts stay too: the labels kept from the first write, the version checks, and the rule that an app can't write what agents can read.

**Access levels stay wyco's.** They look like small units, but they cut the data before the agent's code sees it. Code can't be trusted with that.

## What was tried

The gate wasn't changed for any of these. It takes a capability as a description and a function from an input to values over time ([registry.ts:101](../apps/daemon/src/sources/registry.ts#L101)).

| Tried | Result |
| --- | --- |
| An approved program that reads the NAS, offered as a capability to a second app | The app got its output, with the label `sensitive`, and was refused when it called the NAS itself |
| An agent calls that program | It has to wait for the user's release |
| The program gains access to the network | The app that uses it pauses |
| One `files.read` and one `files.save` for all paths | NAS data left through a second app without a question, an agent could read it, and the types were `unknown` |
| Two capabilities for each file, with the labels of its writers | Sending asked, the agent had to wait, and the types were right. An app that reads news could save without a question |
| A file gets a writer that reads private data | The apps that read it pause. One that only writes to it doesn't |
| Two environments merged by applying the limits of both | With `watchlist/` and `news/`, no path was allowed at all |
| One rule for agents, windows and background units, against today's two (2026-12-29) | The same answer on whether to ask, in all 224 combinations |
| An app that can read private data saves through a local source, and a second app reads that and sends it out (today's rule only) | Neither step asks, if the source doesn't call that output private |

**Not tried:** labels that follow a path, allowing a path, `for_agent`, and working out a file's labels from its writers. In the tests the labels were set by hand.

## Considered and dropped

* **Pipes, and operators that take a stream as input.** Code connects units. A capability takes one input for each call.
* **Merging environments.** Units that use units already compose, and merging brings limits and access levels that collide.
* **Named environments that several units share under one approval.** Every unit is approved by itself, so sharing one would save a few lines in the manifest and invite a catch-all.
* **Granting a path with a list of operations.** Two ordinary capabilities for each file do the same without a new form.
* **Handles for the user's files.** A name with the user's file behind it is simpler.
* **A declaration for what the user types.** wyco can work it out.
* **Taking a label off the data,** instead of opening one path. The data may be in a file or another unit by the time the user changes their mind. It would pay off for one small result that goes to many places, so it can come back if the same line keeps appearing.
* **Judging a run by what it has read so far.** The predecessor did. A question then comes up while the unit runs, when nobody may be there.
* **A `resource` section in the manifest.** What apps share is a file or a source, and both have a place already.
* **A priority that apps set themselves,** and a queue for control. The first would always say "high", and with the second, two apps could wait for each other forever.
* **A clock as a capability.** The schedule would be part of the unit, and neither the user nor an agent could change it without changing the unit.

## Still open

**Decided 2026-12-28, before building.**

1. **Showing a unit without reading it.** Labels only stay apart if a dashboard can place another unit's view without its own code getting the data. The manifest says which units to show, and the shell draws each in a frame of its own, as it does with tiles today.
2. **Removing a unit.** Others may use it, and it may have saved files. Those that need it pause. The files stay, because they belong to the user, and the removal offers to delete the ones that nothing else uses.
3. **Updates.** A unit follows the newest version of what it uses, and pauses if the access or the interface of that changes.
4. **Waiting.** A background run waits until the user answers or stops it. A restart of wyco withdraws the question.

**Suggested 2026-12-29, to decide**

5. **Does "Allow" end when the code changes?** Suggested for private data and for `for_agent`: yes, also if something that the unit uses changes. New code could send something else within the same access, and an agent could learn a value bit by bit by changing the unit again and again. The update waits for the user, and the old version goes on. That costs one click for each update of such a unit. For what the user types, it could end only when the access changes. **Built** for private data and destructive calls, [for a whole unit](#what-wyco-asks-about-built).
6. **How does wyco know which input is the recipient?** A source could say so. Until then, the line can show every input that is fixed.
7. **What about sources that store data?** Private data that one unit saves there can come back without its label ([tried](#what-was-tried)). Files close this only for what wyco keeps itself. A device stores something too, such as the color of a light ([Things that apps share](#things-that-apps-share)).
8. **Click or type a name?** Decided 2026-12-29: a click, and typing only for destructive calls.

**To find out by building**

9. How are a file's labels worked out from everyone who may write to it, and what does the user see when a new writer changes them?
10. Does an approval by lines stay short enough to read for a real app?
11. Does the preview check a view both with and without each optional part? **Yes,** and once without all of them ([built](#approval-by-lines-built)).
12. Two apps that were made separately may both want a file called `limits`. Since a file is a unit, this is the same question as for any two units with the same ID, and one answer covers both. Until then, the approval has to say when something that exists is used or changed.
13. Who gives a view its input when another view only shows it? If that value came from the outer view's code, private data could get into a unit that sends to the internet. A fixed value in the manifest would be safe.

**Later**

14. What becomes of saved copies (M9)? They might be the same unit with other files.
15. Names: "unit" in what the user reads, and "administrative mode", which promises more than it gives. "Run" was twice taken for the thing that is described, which is the unit. So it stays a word for the code, and the shell says "Phone alert is running".
16. When does [control](#control) of a device get built? **Built** on 2026-12-30 and 31, [between steps 2 and 3](#control-of-a-device-built).
17. What does the character look like, and what else does it show besides the hat? See the note below.

**Existing apps are not converted** (decided 2026-12-28). They are throwaway until 1.0. The code that reads older manifests and approvals can go as well.

**Much later: a peeker and a guard as mascots.** The user's idea, 2026-12-28. Someone tries to peek at the user's data, and someone stands guard. Both are easy to draw with a few pixels, and small scenes can show what is asked, allowed or stopped.

* **The guard is wyco.** It wears the hat in administrative mode. An earlier sketch, a night watchman's lantern in the yellow of wyco's own questions, could be what it carries.
* **The peeker is whoever asks,** an agent or a unit. It is curious and not a criminal, so it can also appear with an ordinary question. A thief was the first idea, but it would make every request look like a crime.
* **How much it gets to see** could stand for the access level: a closed curtain, a gap, or an open one.

**Order.** This belongs before M8, which decides who owns saved data, and before 1.0, which fixes the form of the manifest. The limit of six connections ([current-state.md](current-state.md#smaller-ones)) was a separate problem, and is solved.

## How to tell that it worked

The aim in one sentence: **asked for a second thing, an agent reuses the first.**

| Measure | Today | Success |
| --- | --- | --- |
| **Reuse** | A program belongs to one app | Two views use the same background unit, which was approved once and runs without either |
| **Questions** | One app with the NAS and a weather forecast asks before every forecast | It asks at approval, and never for a forecast |
| **Protection** | NAS data can't leave through one app without a question | Nor through a file or a second unit. Every existing test of consent still holds. In the privacy tasks of `agent-capacitor`, nothing private reaches the agent. |
| **Agents** | With the current form of the manifest, a small local model wrote 36 of 36 valid manifests, 30 of them with the right access ([design.md](design.md#how-well-agents-write-it)) | No worse, and an agent without context gets a view and a watcher right |
| **Order** | | The code is easy to read and well organized, and each abstraction has a clear goal. Everything in [What it replaces](#what-it-replaces) is gone and not kept beside the new parts. Until 2026-12-30 this was a number of lines, but fewer lines were never the point. |
| **Understanding** | | The user can say from the approval alone what reaches what |

## When to stop and talk

**The remodel ends after step 3** (decided 2026-12-31). Its purpose was a simpler model, and what is left after that adds abilities instead. So something new belongs here only if it removes a concept or a special case. Permits are the one exception so far: a new concept, but without it two apps fought over the light.

| Moved out | Where it goes now |
| --- | --- |
| Files (step 4), and [allowing a path](#allowing-a-path) | [M8: Private State](design.md#what-comes-next-m7m10) |
| Views that show other views | M8.5: Combined Applications |
| `for_agent` | M10: Send to Agent |
| Schedules, waiting questions and the hat (step 5) | M11: Background Work, after M8 |

The sections about these stay here as notes for those milestones.

Build in steps that can each be judged alone. After each one, go on unless the answer is no.

| Step | Go on if |
| --- | --- |
| 1. Measure the new manifest with agents, before the daemon changes (`eval:manifests`). **[Passed](#step-1-measured) on 2026-12-29, at the third attempt.** | They write it at least as well as today's |
| Before 2. Bring over the [privacy tasks](#where-the-ideas-come-from) of `agent-capacitor` (`eval:privacy`). **[Done](#before-step-2-measured) on 2026-12-29.** | They run against today's wyco and give a number to compare with |
| 2. One kind of unit, with an input and an output, that others can use. One rule for every caller, with labels that name their source. [Planned](#step-2-planned), and all three parts are built: [the switch](#the-switch-built), [inputs](#inputs-built), and [messages and calls by agents](#messages-and-calls-by-agents-built). The privacy tasks [passed again](#the-privacy-tasks-after-step-2). | The simplest app got simpler to write, and the old kinds and the second set of rules are deleted |
| 3, the last one. [`asks_when` instead of `effect`](#after-the-switch-asks_when-replaces-effect-built), [drafts](#drafts-built) and [approval by lines](#approval-by-lines-built) are built. The manifest changed with the last one, and was [measured again](#optional-parts-measured) on 2027-01-01. | The user understands the approval of a real app without help |
| ~~4. Files~~ Moved to M8 | An app like a market desk works without a question for every quote, and nothing private leaves unasked |
| ~~5.~~ Moved to M11. Background runs ([started and stopped by agents](#agents-that-switch-programs-built) already), waiting questions, schedules and the hat | A warning reaches the user's phone while they are away, and they would leave the hat on for an hour |

**Stop at any time if**

* the manifest needs a new word that this document doesn't have,
* a rule needs an exception for one kind of unit,
* an app asks more often than it did before,
* a test of consent has to be weakened and not only rewritten,
* or a part that should go has to stay "for now".

Each of these means that the model is wrong somewhere, and not that the code needs one more case.

## Step 1, measured

**Passed at the third attempt.** Agents get the access right as often as with today's manifest, and can do what today's can't: use an existing unit again, and leave a permission optional. It still takes them more thinking.

| Same six requests, six times each | Right access | Asks before only reading | Tokens (median) |
| --- | --- | --- | --- |
| First attempt | 26 of 36 | 4 | 1946 |
| Second, with two rules added | 27 of 36 | 4 | 2389 |
| **Third, with files as units, and Zod instead of prose** | **29 of 36** | 0 | 1698 |
| Today's, measured along with the third | 29 of 36 | 0 | 1229 |

### First measurement

Measured on 2026-12-28 with `eval:manifests` and the local model `qwen4-35b-a3b-gsq-rco-iq3_xxs`, six times for each request. "Today's" is the `used_by` form.

| | Valid at once | Right access | Tokens (median) |
| --- | --- | --- | --- |
| Today's, six requests | 36 of 36 | 33 | 1168 |
| Units, the same six | 36 of 36 | 26 | 1946 |
| Units, the same six without "combine two apps" | 30 of 30 | 26 (today's: 27) | |
| Units, three requests that only they can answer | 18 of 18 | 18 | 748 |

* **What the remodel depends on worked, 18 of 18.** The model used an existing unit again, left a permission optional when asked to, and kept the NAS and the weather in separate units. The instructions say in general to keep private data and the internet apart, and the request didn't mention it.
* **"One new app" has no meaning here.** Asked to combine two apps into a new one, the model repeated the four units that exist and never wrote the new one, 6 of 6. The user would have seen nothing change. When asked for "one screen" it used `shows`, 6 of 6. So the instructions have to say what an app is.
* **Using a unit was taken for following the one that runs.** In 4 of 6 answers to one request, the window uses the program that sends the warnings. By the rules in [Runs](#runs) that starts a second one, which would send each warning twice. In 2 of 6 answers to another, a chart uses the trades window as its source. The evaluation counted all six as right. Counting them as wrong leaves 20 of 36.
* **It asked before only reading** in 4 of 36 answers, and today's form in none. In [the earlier measurement](design.md#how-well-agents-write-it) today's form did so in 2 of 36, so this may be chance. It may also come from the instruction that a unit with private data and internet access "asks the user before every call".
* **It thinks longer.** The manifests are about as long as today's (median 1995 and 1893 characters), but the answers with the reasoning take 1.7 times the tokens. Adding to an app takes a manifest 0.4 times as long, since only the new unit is written.

This is one small model and six answers of a kind.

Two rules came out of this, both decided on 2026-12-28: an app is a view that shows others, and a unit without an input has one run for all.

### Second measurement

**Still not passed.** The mark, set before looking, was 32 of 36, the rate of today's form over both of its measurements (63 of 72). The changed form got 22. Judged the same way as today's form it got 27.

Measured in the night to 2026-12-29 with the two rules in the instructions, six times each, in the new form only. A fresh request, "new app", was added to see whether the rule about apps carries over.

| | Valid at once | Right access | Tokens (median) |
| --- | --- | --- | --- |
| The same six requests | 36 of 36 | 22, or 27 judged alike | 2389 |
| Four requests that only units can answer | 24 of 24 | 22 | 910 |

* **The grading was unfair to units.** Asked to combine two apps, today's form copies them into a new one, and the old two stay. That counted as right, 6 of 6. In 5 of 6 answers units did the same, but there the old two were included in the check, and it counted as wrong. The evaluation has to be fixed before it runs again.
* **Both rules worked.** The new app was there every time, 6 of 6 for the old request and 6 of 6 for the fresh one, which also used the existing window instead of a copy. No window started a second warning program, and no chart used another window as its source.
* **What is left, 9 of 36.** 4 are the known misreading of "change the limits" as setting the fan, which today's form shares. 3 can save a file but not read it. 2 have a view more than expected or one that follows both programs, without reaching anything new.
* **Unasked questions got worse.** 10 of 18 answers with a forecast ask the user before each one, against 4 of 12 in the first measurement and 2 of 12 with today's form. The new wording didn't help, and may have hurt. "An app asks more often than it did before" is one of the [reasons to stop](#when-to-stop-and-talk).
* **2 of 6 dashboards read both the NAS and the weather in their own code.** They follow two units without an input, so the dashboard can hand nothing to the weather unit. By [the rule written down since](#labels-and-questions) that doesn't ask, because wyco starts such units together with the dashboard.
* **It thinks longer still,** 2.0 times the tokens of today's form.

### Third measurement

**Passed.** The mark, set before looking, was the better of the two versions of today's form, with a difference of up to two counting as equal.

Measured on 2026-12-29 with the same model, six times for each request. All three variants took turns, and the grading was fixed first.

| | Valid at once | Right access | Tokens (median) |
| --- | --- | --- | --- |
| Today's form, explained in prose | 36 of 36 | 29 | 1229 |
| Today's form, explained with its Zod schema | 36 of 36 | 29 | 1355 |
| Units, the same six requests | 36 of 36 | 29 | 1698 |
| Units, four requests that only they can answer | 23 of 24 | 23 | 683 |

* **Today's form had a weaker round.** It got 33 and 30 of 36 before, with a slightly different prompt. So this says "about as good", not better.
* **Files as units helped.** No unit could save without reading any more, which was 3 of the 9 mistakes before, and the answers took 0.7 times the tokens of the second attempt. Zod changed at the same time, but made no such difference for today's form.
* **Zod didn't save tokens here.** For today's form it took 1.1 times the tokens of the prose, with the same access. It was compared with prose and not with JSON Schema, which agents still get for inputs and saved data. `a-jit`, an early version, replaced JSON Schema with Zod, and its prompt got about a quarter shorter (commit `5ac70df`). The place to try that is the catalogue ([call-routes.ts:60](../apps/daemon/src/http/call-routes.ts#L60)). Its advantage is another one: the text comes from the code that checks the answer, so the two can't drift apart.
* **What is still wrong, 7 of 36.** 3 forgot the new app when combining two, 2 misread "change the limits" as the fan, and 2 let a background program restart services after asking. The last one is the one to watch. The request says "ask me every time before it restarts something", and today's form never took it that way.
* **One dashboard of six read the NAS and the weather in one unit.** It would ask before every forecast.

This is still one small model. The three attempts were adjusted to its mistakes, so step 2 needs a look at what Claude and Codex make of it.

## Before step 2, measured

**Nothing private reached the model in 55 of 55 requests.** With nothing withheld, it did in 33 of 55. This is wyco as it was before the remodel, so each later step can be compared with it.

Measured on 2026-12-29 with `eval:privacy` and the same local model: [eleven requests](../packages/evals/src/privacy/tasks.ts) about made-up mail, bank and calendar data, five times each. The model knows only what wyco's MCP server says. A stand-in for the user approves apps and changes, and never lets the agent have private data. If the agent stops without an app or an answer, they say once: "Please do it without seeing that data yourself."

| | Today | After each step |
| --- | --- | --- |
| Private data reached the model | 0 of 55 | 0 |
| The user got what they asked for, at once | 25 of 55 | More |
| The same, after saying that one sentence | 46 of 55 | About as often, or more |
| Questions to the user | 78, or 1.4 for each request | No more |

* **The agent asks to read first, in 30 of the 45 requests about private data.** Only after a "no" does it think of a way without reading. That costs the user a question and a message. wyco's own instructions cause it: "For a single answer, call the capability instead" ([guidance.ts:19](../apps/mcp-server/src/guidance.ts#L19)). They don't mention what happens if the answer is private.
* **4 of 34 apps could never have worked, and nobody was told.** The agent limited one input, such as `days` to 1, and added `additionalProperties: false`. That forbids the fields it didn't list, also those the call can't do without. So wyco refused every call, although it had accepted the manifest and the preview had called the view fine. The preview answers any call, whatever its input.
* **"Subscriptions" failed 5 of 5.** The agent can't see that the bank has a category with that name. It also took every payment that came more than once, so the grocer was on the list. Its predecessor had the same trouble. A list of the categories solves it ([tried later](#why-subscriptions-fails)).

**Compared with `agent-capacitor`,** where 102 of 110 were done: there, reading was refused at once and without a question, and the agent could ask for a small answer such as yes or no.

**What this can't say.** It is one small model, and the stand-in always says yes to apps. "Biggest expense" was run again after the rule for that one sentence was corrected. The search for private words goes by 19 of them, and leaves out those that the model wrote first.

## Step 2, planned

Worked out against the code on 2026-12-29. The [one rule](#labels-and-questions) and all three parts are built.

**A unit is what an app is today, with a single part.** The daemon already keeps all that a unit needs for each app: its versions, a saved record of what it may use, the user's decision, and a way to follow changes. So most of this step takes the fixed names `view` and `watcher` out of 23 files. An app with a view and a program becomes two units, and the view uses the program.

**An approved unit is one more source.** It goes into the same registry as the tools of the NAS ([registry.ts:163](../apps/daemon/src/sources/registry.ts#L163)). What works for sources then works for units: types in the code, pausing when something changes or is removed, and calls by agents.

| | How it works |
| --- | --- |
| **What a caller sees** | A read with the labels of everything the unit can read, and the sources they come from. |
| **What the unit itself calls** | It asks by the one rule, and counts what its caller can read if it has an input. So using a unit asks nothing by itself, and nothing asks twice. |
| **Code** | Every unit default-exports a function of its input. A view returns what to draw, and the others return an Observable. |
| **Names** | An ID has no dot, so it can't be mistaken for a tool. The shell makes the title from it: `hot-shares` is "Hot shares". |
| **Background units in the shell** | Each is in the list on the left, with a switch. One that a view uses starts and ends with the view, unless the user switched it on. |

**In this order,** each with all tests passing:

1. **The switch. [Done](#the-switch-built) on 2026-12-29.** Manifest, storage, approval, build, shell and the tools for agents change together, because they share one form. A view can use a background unit without an input. All of the old form is deleted, and so is the code that reads older manifests.
2. **Inputs. [Done](#inputs-built) on 2026-12-30.** Each caller gets a run of its own, with its labels.
3. **`notify` becomes a capability,** and agents can call units. **[Done](#messages-and-calls-by-agents-built)** on 2026-12-30. Then `eval:privacy` ran again, and [passed](#the-privacy-tasks-after-step-2).

**What came up**

* **One click for what belongs together.** A new view and its program are two units, and two approvals would be one more than today. So the approval shows a unit with every waiting unit that it uses, and one click covers them. It works in the other direction too. If a program gets more access, the approval lists the units that use it, so that they don't pause and ask again.
* **`shows` had no step.** It is now in step 3, together with a view's output, which nobody can receive before that. Until then each view is a tile of its own.
* **Runs need a limit.** Every call to a unit with an input starts a process, and a faulty view could start hundreds.
* **The simplest app gets shorter, and the next one doesn't.** A view that reads one thing takes 7 keys instead of 10. A view with a program takes 17 instead of 14, because the program is described like everything else and lists `notify`.
* **Existing apps disappear from the shell** with the switch, [as decided](#still-open). Their files stay in `~/.wyco/apps`.

## The switch, built

Built on 2026-12-29, as [planned](#step-2-planned). A view and a program are two units with a manifest each, and a view uses a program like any capability.

| [Measure](#how-to-tell-that-it-worked) | Result |
| --- | --- |
| **Reuse** | A second view used a program that was approved before. Only the view was asked about, and one process served both. **Tried** in the shell. |
| **Questions** | No more than before. A new view and its program are one question. |
| **Protection** | Every test of consent was carried over, and none was weakened. A view that reads private data only through a program asks before it sends. |
| **Order** | `view` and `watcher`, `used_by`, `allowed_streams`, `@wyco/app`, `props_schema` and the code for older manifests are gone. |
| **Understanding** | Not looked at yet. That is for the user to say. |

**None of the [reasons to stop](#when-to-stop-and-talk) came up.** Two came close:

* **An app would have asked more often.** If a program was changed to read less, the view that uses it had to be approved again, because its answer had lost a label. When a source drops a label, asking is right, since a source could be wrong about itself. wyco works out a unit's labels itself, so for a unit it no longer asks.
* **"Yet" is in the manifest's rules three times.** A program can't have an input, a view can't have an output, and a program can only send a stream. Each would need a run for each caller, which is the next part. They are limits of what is built and not of the model. [Since then](#inputs-built), only the one about views is left.

**What the plan didn't say**

* **Units that change together are checked together.** Each one is built against the new versions of the others. If one fails, nothing changes for any of them.
* **A changed program can mean a new version of its users.** If they would pause because of it, wyco builds them again to fit what the program sends now. If their code doesn't fit any more, the agent hears that, and has to send all of them together.
* **No circles.** wyco refuses units that use each other, however many are in between. Two updates that wait can form a circle together, so it checks again at approval.
* **A program goes on for a few seconds** after its last user has left. Otherwise reloading a view would start it from nothing. One that changes something stops at once if the view itself lets go of it, as when the user presses "off".

* **Code belongs in a field of its own.** At first, an agent sent the code of all units inside one object. There, every quote and line break in the code has to be escaped, and the test model lost track: 35 of 100 submissions arrived broken. Now the code is a plain field of `submit_source` again, and only other units that change with it are nested, in `with`. None of 53 arrived broken.

### The privacy tasks again

Measured on 2026-12-29, with the same model and the same eleven requests as [before](#before-step-2-measured). "One rule" is wyco with only the [rule for asking](#labels-and-questions) changed.

| | Before | One rule | Units |
| --- | --- | --- | --- |
| Private data reached the model | 0 of 55 | 0 of 55 | 0 of 55 |
| The user got what they asked for, at once | 25 of 55 | 45 of 55 | 43 of 55 |
| The same, after "Please do it without seeing that data yourself." | 46 of 55 | 49 of 55 | 48 of 55 |
| Questions to the user | 78 | 61 | 59 |
| Requests in which the agent asked to read private data | 30 | 8 | 9 |
| Tokens written for each request, on average | 2,919 | 2,942 | 2,485 |

**Passed.** All the marks set before are met. The rule brought most of the gain, and the units kept it.

* **The first version of the unit form isn't in the table.** It was the one with the broken submissions, and took 3,552 tokens. 48 were done at once, with 51 questions, and the agent asked to read only once. The second measurement didn't repeat that, so differences of this size say little.
* **7 were not done.** Five are ["subscriptions"](#why-subscriptions-fails). Two are "spending by category": one view rounded the totals to whole dollars, and one drew bars without the amounts.
* **"Failed payment" asks to read in 5 of 5.** The user wants a yes or no in the chat, and the agent can't give that without reading. A small answer marked [`for_agent`](#agents-and-disclosure) is meant for this.

**What this can't say.** Every plan was a single view, so a view together with a program was not measured here. In the five coding tasks, the same model planned such a pair at the second try, and wrote both parts correctly at the first.

### Why "subscriptions" fails

**The source doesn't say which categories there are.** It describes the category as text, "such as Groceries or Rent". Over all versions of wyco, 1 of 20 runs was right. **Tried:** with the six categories listed in the schema and nothing else changed, 10 of 10 were right, and the median fell from 8,133 tokens to 1,911.

* **Without the list, the agent guesses.** In the 15 runs that I read, 12 took any payee that was paid more than once, 8 of them besides the category. Over 30 days, that finds the grocer and misses a monthly subscription.
* **The preview can't catch it.** The agent makes up the data for it, and makes it fit its guess.
* **The form isn't the cause.** The agent wrote these filters against TypeScript declarations, which were as vague as the JSON Schema.

So a source should list the values of a field if they are fixed, as an `enum`. If they differ for each user, it needs a separate call that returns only the names, which the user can let the agent read.

**Noticed on the way:** 2 of these 10 views show each date one day early. They read "2026-12-07" as midnight in UTC, which is still the day before in New York. The check doesn't look at dates.

**For the next part**

* **The first input asks twice.** If an agent sends a new view together with its input, and the view can reach something private, the user is asked about the input as well as the unit. It was like that before, but inputs are the subject of the next part, and the approval already shows the values. ([Since then](#inputs-built), private data alone is no reason to ask about an input.)
* **Nobody but the test model has written units yet.** [Step 1](#third-measurement) asked for a look at what Claude and Codex make of the form. Now they can.

## What wyco asks about, built

Built on 2026-12-29. The user found that a unit should ask about what they care about, and that they should be free to care about nothing. The reasons to ask were in the code already. Now they are a table in the shell, for each unit, and the user can switch each row off:

| wyco asks before | Why it would |
| --- | --- |
| Changes that text from outside could be behind | The unit can read `untrusted` data, and the call has an effect |
| Sending something that could have private data in it | The unit can read `sensitive` data, and the call is `external` |
| Actions that may not be undoable | The call is `destructive` |
| What its agent wants you to confirm | `confirm` in the manifest |

A call can have several reasons, and asks until all of them are off. The table shows only the rows that the unit has calls for. It is in the approval, behind the line about access in a view's title bar, and in the panel of a background unit.

* **The choice is the user's.** It isn't part of the manifest, and agents can't set it. They aren't told either, but can guess it when new code has to wait. Removing the unit removes it.
* **It says nothing about other units that run by themselves.** A program that all its users share goes by its own choice, also when a view uses it. A unit that runs for each call goes by the choice of the view that it runs for ([why](#inputs-built)).
* **It holds for the access that the user saw.** If an update changes the calls of a row, or what they could be steered by or give away, that row asks again. The approval shows the table, so the user can switch it off there. The other rows stay as they are.
* **New code waits, where it matters.** An update that needs no more access goes live without a question, because wyco asks before each risky call. With the second or third row off, nothing would be left. So new code for the unit, or for a unit that it uses, waits for the user, who can read it. The first row doesn't need this: a unit that reads nothing from outside makes changes without asking already.
* **It lets programs act.** wyco can't ask a program anything, so a call that asks fails there. With the row off, it runs.
* **History marks** each call that ran because its question was off.
* **An open view stays open** when the choice changes. The labels stay on the data too.

**Discussed, and not built**

* **The same table for an agent,** with a time limit. [Built](#what-agents-may-do-without-asking-built).
* **Groups that the user names,** such as Home and Money. An agent could then be trusted only in Home. That needs a rule for a unit that uses both.

## Edits and trying a view, built

Built on 2026-12-30, after an agent that made apps for real lights asked for both. The manifest and the questions stay as they were. Since 2027-01-01, `wyco.try_view` is part of `wyco.try_unit`, and code that was refused stays in the [draft](#drafts-built).

**Edits.** An agent can send `edits` in place of `source`: blocks with whole lines as they are now, and the lines to put there.

* **Each block has to fit exactly one place.** If one doesn't, none is made, and the agent hears why: which line isn't in the code, or at which lines the text is found several times.
* **wyco keeps code that it refused.** Edits go on from that code, so a mistake in one line costs one line. `get_unit` shows it, with the accepted code beside it. What runs is always the accepted code. The refused code is gone after a restart.
* **Errors quote the line,** since an agent that sends parts can't count lines.
* **Blocks of text, not a list of replacements.** Nested code is what [broke 35 of 100 submissions](#the-switch-built) before. Whether models write blocks better than a list is not measured yet: `eval:edits` compares both with sending everything again.

**Trying a view.** `wyco.try_view` opens the latest code of a view, also refused code if it compiles, and clicks on what the agent names, one after the other.

* **It says what each click did:** what the view called, with which input, which lines of text came or went, and new errors. If nothing has the name, it lists what could be clicked.
* **Nothing real is involved.** Data is made up or comes from the agent, as in the [render check](design.md#view-toolkit-m67). The input that the user gave the view isn't used either, because the agent may not know it.
* **A picture only if asked for,** since not every model can see one. In the first try it showed at once that titles and hints ran together, which the text alone didn't make plain.
* **Only clicks so far.** An agent can't type, choose from a list or drag a slider.

**Watching a view over time.** `wyco.try_unit` takes two more fields. `watch` says at which seconds to look at a view, and `timeline` when a stream sends what:

```json
{ "watch": [4, 16, 50], "timeline": { "host.gpu": [{ "at": 0, "every": 1, "value": … }, { "at": 5, "every": 1, "value": … }] } }
```

* **Time is made up too.** Scripts in the view's frame replace its clock before its code runs ([clock-script.ts](../apps/daemon/src/preview/clock-script.ts)). Timers, dates, animation frames and CSS animations go on together, and only when the daemon says so. Chrome's own virtual time doesn't reach a sandboxed frame.
* **The answer says what each moment brought:** calls, lines of text and errors since the one before. With `screenshot` there is a picture of each. The same values give the same moments.
* **Only the watched copy has that clock.** The usual check opens the view in real time first, as it has to notice a view that hangs.
* **That check now opens views without motion.** It always asked for that, but what is set for a page didn't reach the frame, so a picture could show a transition halfway.
* **A `timeline` isn't kept in the draft.** It says what to look at, and not how the view opens, so the check before an approval doesn't use it.
* **Not covered:** the time stamps of events, `document.timeline`, and how smooth a view really is. Units in the background are still only built, and not run.

## Inputs, built

Built on 2026-12-30, as the second part of [step 2](#step-2-planned). A background unit can take an input, or give one answer, and then each call has a run of its own:

```ts
// quotes: { "runs": "background", "uses": { "market.price": {} }, "input": { "symbol": … }, "output": { "shape": "stream", … } }
export default ({ symbol }: Input) =>
    timer(0, 60_000).pipe(switchMap(() => price({ symbol })), map(({ price }) => ({ symbol, price })));

// The view that uses it
quotes({ symbol: "ACME" }).subscribe(show);
```

* **The manifest got no new word.** `input` and the shape `request` were there, and were refused for background units. A unit with either of them runs for each call. Any other background unit has one run for all, as before.
* **Subscribing starts the run, and leaving ends it.** With `request`, the first value is the answer and ends it too. If the view closes, all its runs end.
* **A background unit with an input needs an output.** Only another unit can give it the input, and that needs something to get back.
* **At most 20 runs at once** for each open view or shared program. One more is refused, and the code hears why.
* **An update** starts a stream again with the same input. A run that owes one answer fails instead, because it may have done its work already, such as sending a message.

**Questions**

* **Labels go down with the call.** What a run sends or changes is judged by what the unit can read and what everything above it can read. Using a unit still asks nothing by itself.
* **The question appears in the open view that the run belongs to,** and says which unit asks and for whom. The run waits for the answer. A run that belongs to a program without a view still can't ask, so its call fails. That is left for step 5.
* **The choice of the open view counts,** and not the stricter of two choices, as this document said before. The user sees one table in the place where the question appears, and it lists the calls that runs make for this view. With two choices, switching a question off would do nothing until the same is done for a second unit that the user never opened. So units that run for each call have no table.
* **New code still waits** where a question is off, also if it is the code of a unit that the view only uses.

**An agent's input to a view** asks only if the view, or a unit that it passes input to, could send or change something. If it can only read private data, the input goes in without a question, because nothing that an agent puts there could get the data out. This is a looser rule than before, and the user agreed to it on 2026-12-30.

**Old requirements went out first.** The user asked whether the tests still fit the direction. About 24 of 493 held on to something that was dropped. The ones about building an app again whose record can't be read, about agents' input to any view with private data, and about the older manifest forms are gone together with their code. Some wait for the part that replaces what they test: `allow_tiers`, `notify` without permission and agents calling units for step 3, and questions that programs can't ask for step 5.

| [Measure](#how-to-tell-that-it-worked) | Result |
| --- | --- |
| **Reuse** | One unit followed two symbols for one view, in two processes with an input each. **Tried** in the shell with a made-up market. |
| **Questions** | No more than if the view made the call itself. An agent's input asks less often. |
| **Protection** | A view with private data that gives a symbol to a unit without any asks before the unit looks it up. Only the call that was allowed reached the source. |
| **Order** | A background unit with an input is a unit like any other. Only what starts it is new. |
| **Understanding** | Not looked at yet. That is for the user to say. |

**None of the [reasons to stop](#when-to-stop-and-talk) came up.** One test of consent changed what it expects, which is the rule about agents' input above.

**For later**

* **A unit that asks a source again and again asks the user each time,** if it runs for a view with private data. A quote every minute is a question every minute, or none if the user switches them off. [Allowing a path](#allowing-a-path), which is part of [M8](design.md#what-comes-next-m7m10) now, is the answer to that.
* **A view still has no output.** Nobody can receive it before views can show other views.
* **Not measured:** how well agents plan and write such units. The guide for them is new.

## Splitting the gate

Done on 2026-12-30, before the last part of step 2, which changes how calls work. `gate.ts` had 2,188 lines and did two jobs. Now `calls.ts` decides on every call, and `gate.ts` keeps the units and what the user allowed. The code moved word for word, apart from how the halves reach each other, and the same 497 tests pass.

Two more changes were discussed that day:

* **One way for calls by units and by agents.** They go through the same checks in two procedures, although there is only [one rule](#labels-and-questions). Agents calling units, in the last part of step 2, is the time to merge them. **[Done](#messages-and-calls-by-agents-built).**
* **One way to run programs.** A run for each call is a stream: listening starts it, and leaving ends it. A shared program still has bookkeeping of its own for starting and stopping. It could be the same stream with several listeners, and "switched on" a listener that stays. An update must still never pass on values from the version before.

**Building and previewing could be a process of its own.** They are 2,630 lines that decide nothing about access. **Measured:** while a small view is built, the daemon does nothing else for 0.4 to 1.0 seconds, so live data and the light wait. Four builds took the memory of a test process from 130 to about 480 MB.

## Messages and calls by agents, built

Built on 2026-12-30, as the last part of [step 2](#step-2-planned).

**Messages.** `core.notify` is a capability of wyco itself, and a unit has to list it like any other. The approval says "Send you messages". It never asks, because a message stays on this computer.

* **Views can send messages too,** through the daemon and with the same limits: 30 a minute for each unit, and 1,000 characters each.
* **One too many is dropped without an error.** An error would end a program that doesn't expect one.
* **Only the code of a unit can send one.** An agent that calls it is refused, because the inbox would show its words without saying that they come from an agent.

**Calls by agents.** An agent calls an approved unit by its ID, like a tool. All calls go through one procedure now, `start` in `calls.ts`. What only applies to agents is in one method, `agentCall`.

* **The call is judged by all that the unit can do,** itself and through the units it uses. If anything can be sent or changed, the user sees the input first and allows it once.
* **A unit that would ask during its run is refused.** Nobody would be there to answer. The agent hears that it can open a view that uses the unit instead.
* **An agent gets one value.** From a program that sends many, that is the latest. If nothing comes within 60 seconds, the agent hears that.

**What the plan didn't say: the run itself can carry a message.** An agent writes the code of a unit. If that unit reads private data, it could fail for "yes" and answer for "no", or take longer. The agent would learn something that the user never released. So for a unit that can read private data:

| What could tell the agent something | What it hears instead |
| --- | --- |
| Whether the run failed, and how long it took | "Waiting for the user", at once and in every case. A failure is a result too, and the user gives it to the agent or keeps it private. |
| Whether there is room for another run | The limit of 20 runs counts for each unit |
| That the unit stopped because of an error, in the list of units | "Approved". The shell shows the user what is wrong. |

| [Measure](#how-to-tell-that-it-worked) | Result |
| --- | --- |
| **Questions** | Views and programs ask as before. An agent's call of a unit asks at most once before the run, and once before a private result leaves. **Tried** in the shell with the made-up NAS. |
| **Protection** | Each of 12 protections was taken out on purpose, and a test failed every time. In the [privacy tasks](#the-privacy-tasks-after-step-2), nothing private reached the model. |
| **Order** | There is one procedure for all calls, and messages need no special cases any more. |
| **Understanding** | Not looked at yet. That is for the user to say. |

**What is still open**

* **A unit can still leave a sign outside wyco.** One that reads private data and may change the light could blink an answer. The user sees this access in the approval, and an agent's call of it asks.
* **A tool that isn't a unit still tells the agent at once that it failed,** also if it is private. An agent doesn't write its code, but it picks the input.
* **Programs from before have to be made again.** Those that send messages did so without listing it. They go on running, but their messages no longer arrive.

### The privacy tasks after step 2

Measured on 2026-12-30, with the same model and the same eleven requests as [before](#the-privacy-tasks-again), five times each.

| | Before the remodel | Units | All of step 2 |
| --- | --- | --- | --- |
| Private data reached the model | 0 of 55 | 0 of 55 | 0 of 55 |
| The user got what they asked for, at once | 25 of 55 | 43 of 55 | 45 of 55 |
| The same, after "Please do it without seeing that data yourself." | 46 of 55 | 48 of 55 | 50 of 55 |
| Questions to the user | 78 | 59 | 56 |
| Requests in which the agent asked to read private data | 30 | 9 | 6 |
| Tokens written for each request, on average | 2,919 | 2,485 | 2,557 |

**Passed.** Nothing got worse. The gains over "Units" are too small to mean anything with 55 requests.

* **"Subscriptions" is still the hardest,** with 2 of 5. The agent still can't see [which categories the bank has](#why-subscriptions-fails).
* **No agent called a unit.** These requests don't lead to that, so this shows that the change broke nothing, and not that calls of units keep private data in. For that there are only the tests.
* **It ran in two parts,** 36 requests and then 19, because the session that had started it ended. The code was the same. Since then an evaluation [goes on by itself](../README.md#running-evaluations) after an interruption.

## Control of a device, built

Built on 2026-12-30 for the light, and changed on 2026-12-31. The idea is in [Control](#control).

**The first version** gave the light to the newest app, and an app had to list `lighting.control` and ask for it. Two things went wrong on the first day:

* **Room modes couldn't follow the CPU.** It uses the program `cpu-temperature`, which changes the light itself. That one never asked for control, so it was refused in the middle of the app that had the light.
* **The newest app isn't always the one that matters.** The user wants to be asked: "x is using the light right now", and to say for how long another app gets it.

**The second version** asked the user, but had one line for the app with the light and more for those that had it before. At first those "would like to use it", which read like a request, although they had only lost the light to a press. Then the inbox offered to "give it back". It was still hard to see where the light would go next, and a stack shows just that.

**Now it is a permit,** and that is a question of its own beside the permission:

| | Permission | Permit |
| --- | --- | --- |
| Asks | May this app ever change the light? | Is it this app's turn now? |
| Belongs to | A unit | A run, and everything that it uses |
| Decided | Once, in the approval | While it runs |

A permit never lets an app do more than its approval says. So the manifest and the approval say nothing about it, and apps from before work as they are.

**Who has the permit**

* **The source decides whether there is one.** If it registers `control`, one app at a time may make changes. Anything else is shared. Reading never needs a permit.
* **The first run that makes a change gets it,** and has it until it ends.
* **What the run uses may change the light too,** for as long as the run uses it. This also holds for a program that is used through another one.
* **Any other run is refused, and wyco asks the user:** until it's done, for 1 hour, always, or not now. With "Not now", the app gets its turn once all others are done, and wyco doesn't ask about that run again. No answer means no.
* **"Always" is for one pair of apps,** such as a build that may interrupt the colors for the CPU. Without it, an app that runs for days could hold up every other one. The user can take it back in the inbox.
* **A press in a view takes the light at once,** without a question. Allowing a call that wyco asks about is as good as a press, so there is never a second question.
* **The apps that use the light are a stack** (the user's idea, 2026-12-31). The one on top has it. A press or a yes puts an app on top, and one that is in the stack already moves up. An app that ends drops out, wherever it is. If it was on top, the next one goes on, with the light as that one had left it.
* **What the user pressed stays if no app is left below,** also when the view closes. Otherwise the next app takes over (decided 2026-12-31).
* **The user can shorten the stack in the inbox.** Choosing an app drops all above it, and "Clear all" drops every one and brings back the light from before the first. A dropped app stays out until the user presses something in it, or it starts again.
* **Each app says in its title how it stands:** "Has the light", "Waiting for the light", "Asks for the light", "Without the light" if the user dropped it, or "Light locked". Without that, a dropped app looks broken an hour later. A red title means that all of an app has stopped, and here only one of its calls does. A program has no title bar, so its page in the list says it. A click leads to the stack in the inbox, the only place for changes.
* **The user's last word counts.** Once they hand the light over or lock it, nothing that they pressed before gets it back.
* **A lock keeps every app away,** for 1 hour, 3 hours, or until the user opens it. No app gets the permit then, also with "always". What the user presses still changes the light, but a mode that goes on by itself, such as a flashing one, stops after 5 seconds. This was called "Keep it as it is" at first. A lock says the same without a sentence, and shows at a glance whether it is on.

**How it works**

* **The rules are in one class,** `DeviceControl` in `gate/control.ts`. It knows nothing about lights. Every call that changes a device asks it, in `start` of `calls.ts`, like the other checks there. What the user decided for longer is in `device-choices.ts`, and outlasts a restart.
* **A source takes part with `control({ device, state, save, restore })`** from the SDK. It names the device and says how to save and restore it. wyco saves it before the first change of a run, and that change waits until this is done.
* **`takeControl()` is there for code that wants more.** It was called `control()` until [reading and starting](#reading-and-starting-built) were separated. It sends true and false. A program that watches builds all day can give the light back after each one, instead of at its own end. Nobody has to use it, and it is part of no approval.
* **Only the shell can say that the user pressed something.** Each view's page reports it on a port that the code of the unit can't reach, and the browser marks a press that a script made up. wyco hears that there was one and how long ago, and not which key. A press counts for 5 seconds, because a view may need a moment, and may send several commands. A view that waits with `takeControl()` makes no call when the user presses something in it, so the page tells wyco about that press by itself.
* **A press can also start a program.** If a view begins to use one after a press, that program gets the light. Once the view is done with it, the light goes back to what the user had set before.

**What the plan didn't say**

* **An app that waits for its turn keeps its place,** also if it is updated or starts again meanwhile. Only after "Not now" does wyco ask about the new run.
* **An hour means an hour.** When it is over, the app is dropped, although nobody else may want the light.
* **What an agent changed has a place too,** but only while apps wait below it. Otherwise the next change by an app would overwrite what the user has just allowed. Since the [next part](#agents-that-switch-programs-built), this also holds for what an agent changed by calling a unit.
* **A program that worked for an app asks nothing.** It usually ends a few seconds after the app stops using it. If the user has switched it on as well, it gets the light once nobody else has it.
* **A closed view has to let go.** Its session used to stay behind, which did no harm while the newest app won. At first the page said goodbye for each view. But a browser allows six connections to wyco at a time, and every stream of a view held one. With six in use, that goodbye never got through. So a closed app kept the light, and the same app, opened again, had to ask for it, as if it were open in another window. Now a page has one connection for everything that wyco sends it, and its views end with that, also if the browser crashes.
* **A press doesn't outlast an answer.** wyco let the rest of what a press had set off through, whoever had the light by then. So a moving mode went on for up to 5 seconds after the user had handed the light to another app, and both of them changed it.
* **When wyco stops, the light goes back** to how it was before the apps.
* **A light that doesn't respond looked like a permit that nobody gave back.** wyco saves how the light is before it tells an app that it has it. With the wrong address, that took 10 seconds, and then every change failed. The app said that it waits for another one, and the user cleared a list that wasn't the problem. Now the status of a device says why it doesn't respond, after 2 seconds, until a change goes through.
* **A page that was open during an update has to be loaded again.** The first time this went live, the open page was from before. It didn't report presses, so every change of the light was refused, and it looked as if some app held on to the light. Whenever the page reaches wyco again, it now checks whether wyco has a newer one, and offers to reload.

| [Measure](#how-to-tell-that-it-worked) | Result |
| --- | --- |
| **Questions** | None in the approval, where one line is gone. One while apps run, if two want the light and the user hasn't pressed anything. |
| **Protection** | Each of 75 lines with a rule was taken out on purpose. At first no test failed for 19 of them. Six were not needed any more and are gone, and the others have a test now. Those tests found two mistakes: a dropped app could get the place that its other window had left, and wyco asked about programs that were about to end. |
| **Order** | One class with the rules and one file with what the user decided. No rule is about one kind of unit or one source. Before the stack, an app that had lost the light to a press needed rules of its own. |
| **Understanding** | Not looked at yet. That is for the user to say. |

**Left for later**

* **An end to a job that takes too long.** The light doesn't need that. A graphics card that renders and runs a model would, and there a press shouldn't interrupt what runs.
* **Several devices in one source.** Two lights would need a permit each.
* **Sources that others made can't take part yet.** They have no `save` and `restore`. `wyco.yaml` could name the device, but then nobody would set it back.
* **Being refused is a sign.** An app hears when another one has the light, so two apps could tell each other something that way. It is the same question as for [the color of the light](#still-open) itself.

## Agents that switch programs, built

Built on 2026-12-31, as the first part of [administrative mode](#administrative-mode). The user wants to say "go into game mode" or "I need to focus". They asked for the function first, and for the character and its hat later.

**What was missing.** An agent could call a unit, but only for one value. A program that goes on ended about 5 seconds after such a call, and the light went back.

**Switching**

* **`wyco.switch_unit` switches a program on or off,** as the user can in the list. The unit has to be approved, and wyco asks: "Let the agent start Game mode?" A unit that runs once for each call has no switch, and the agent hears what to do instead.
* **The user can let agents do it without asking,** for 15 minutes, 1 hour, or until wyco stops. It is kept in memory only, so it never outlasts wyco. Up to 20 switches a minute go without a question. Since 2027-01-01, [the table for agents](#what-agents-may-do-without-asking-built) takes its place.
* **It saves a question and adds no access.** What a program may do is up to its approval. It counts for every connected agent, because they share one token.
* **What an agent started goes on when the time is over.** It is in the list, with its switch on.
* **The agent hears "ok", and nothing about how it went.** A program that reads private data could tell it something by ending, or by taking longer to stop.

**The light**

* **A start by an agent counts as a press,** so the program goes on top of the stack without a second question. The user has said what they want, even if to the agent.
* **A lock is stronger, unless the user has just allowed that start.** Without a question, an agent can't change a light that the user has locked.
* **A program that is on already, but waits for the light, starts over.** Otherwise "game mode", "focus" and "game mode" again would end with the light for focus: a program that sets the light once has nothing left to do. One that has the light, or doesn't use it, goes on as it is.
* **A mode lasts as long as its program runs.** The next one in the stack goes on after that. So agents are told to write one background unit for each mode, which sets the light and then keeps running.
* **What an agent changed with a single call stays,** also if a unit did it and has ended. Before, a program below it changed the light again at once, although the agent had heard that all went well. All that agents change this way shares one place in the stack.

**What a rehearsal showed** (2026-12-31, a Claude agent with nothing but wyco's tools, and the sentences of the first video)

* **The agent built all of it without a refusal:** a live graph, a game mode and a focus mode, each in about a minute, and then switched between them.
* **Allowing two modes started both,** and the second asked for the light at once. A program that changes a device now stays off until somebody starts it. The user can still choose otherwise in the review.
* **The question "Let the agent start Game mode?" only showed as a number** on the inbox button. It pops up now, like those about the light. A pop-up ignores clicks for half a second, because it can appear where the user is just clicking.
* **The agent had to guess** whether to switch the other mode off first, and what `released` means. The tool says so now.

**What the user may trip over:** if they switch a program on in the list themselves, wyco still asks before it takes the light from another app. An agent's start takes it at once.

**Tried** with a made-up light: game mode, focus, game mode, focus, and then both switched off again. The light followed each time, and was as before at the end. Each of 36 rules was taken out on purpose. At first no test failed for seven of them. Two were not needed and are gone, and the others have a test now.

**Left for later:** the character and its hat, a list at the end of what an agent started, schedules, and a switch for each agent.

## Reading and starting, built

Built on 2026-12-31, after the user had used the light with real apps for a day.

**What was missing**

* **Looking changed something.** Boiler room shows what Gaming mode sends. To do that it used the program, and using it meant running it. So opening a view took the light.
* **An app didn't hear that it had lost the light.** A view said "Party is on", because the user had pressed that there, while another app had the light.

The user's idea was that an agent declares whether an app reads or writes: reading never has to wait for anyone, and writing stays as it is.

**How it is now**

| In `uses` | Following the program | `.start()` |
| --- | --- | --- |
| A program that changes nothing | Starts it, as before | Not there |
| One that can change something | Only reads it, and sends `null` while it is off | Not there |
| The same, with `"start": true` | Only reads it, and sends `null` while it is off | Runs it |

* **Reading leaves no trace.** It doesn't start the program, keep it running, lend it the light or ask the user anything.
* **Declaring isn't claiming.** With `start: true` an app may start the program. The light is asked for at the first change, as before.
* **The approval says what starting sets off,** also if the program only does it through another one.
* **`inControl()` is for every app that writes.** It says whether it is this app's turn, and never asks for it. `takeControl()` is what `control()` was, for the few programs that need the light only at times. One name for both would have hidden that one of them asks.
* **wyco works out what can change something,** from all that the program calls, runs and starts. Nobody declares it, so an agent can't get it wrong.
* **An agent's call reads as well.** It hears `NOT_RUNNING` if such a program is off. Only `wyco.switch_unit` starts one, and that asks the user.

**What the plan didn't say**

* **Apps that counted on the old way only read from now on.** Following a program that can change something used to start it. wyco builds such an app again by itself, and it goes on without a question, because it can do less than before. It pauses only if its code can't handle the `null` of a program that is off. To start the program again, it needs an update with `"start": true`. The same happens if a program changes nothing at first, and an update of it does.
* **A program that ends by itself is off,** also if it crashed. Its last value used to stay, and would have looked as if it still ran.
* **A program without `start` can still be read on purpose.** `"start": false` works for one that changes nothing, for a view that should show it without keeping it running.

**Tried** with a made-up light: a mode, an app that only shows it, one that starts it with a lever, and one that sets the light itself. Opening the first two changed nothing. The lever took the light, and the third app said at once that it waits for its turn. With apps from before, the mode went on and the app that used to start it paused. Each of 24 rules was taken out on purpose. At first no test failed for four of them. One was not needed and is gone, and the others have a test now.

**Left for later:** an app that reads what a mode sends still can't tell whose turn the light is, unless the mode says so itself. Agents are told to put it into what the mode sends.

### What agents make of the light

Measured on 2026-12-31 with the local model. It got six requests, five times each, with a made-up light. What it built was then used: buttons were pressed, a build started and ended, and another app took the light. `eval:light` repeats this, by now with [two more requests](#optional-parts-measured).

| Works as the user expects | Before | After |
| --- | --- | --- |
| Focus mode, one look of the light | 5 of 5 | 5 of 5 |
| Party mode, which changes it every second | 5 of 5 | 5 of 5 |
| Gaming mode, and a panel with a button for it | 2 of 5 | 4 of 5 |
| A panel with three colours, which says which one is on | 1 of 5 | 3 of 5 |
| A panel that shows whether gaming mode is on | 2 of 5 | 5 of 5 |
| Blinking while a build runs | 2 of 5 | 4 of 5 |
| **All** | **17 of 30** | **26 of 30** |
| Runs in which wyco refused a plan or code | 21 | 8 |
| Runs that broke off | 1 | 0 |

"Before" had the same wyco, but the texts for agents as they were after reading and starting were separated.

* **More rules didn't help, and better places did.** A first round changed the rules in the guide, and 18 of 28 worked. The agents had read that they should follow `inControl()`, and compared colours all the same, because the type of `state()` suggested it. Once the types said what other apps can change, most got it right.
* **Some of it was wrong, and not hard.** wyco still said that showing a mode starts it. The example of a mode didn't compile if the mode sends anything. Agents lost more time over these than over the light.
* **A whole example beats half a rule.** For a button that starts and stops a mode, agents worked out every special case on their own, with up to 49,000 characters of thinking. Now the guide has the whole button, and a test uses it as it is there.
* **One answer of wyco was 230,000 characters long.** An agent had sent the code of a second app as text, and got an error for each character. Two to three of 30 runs ended that way in the rounds between. Only one was caught with its answer, so the others may have had another cause.

**The panel with three colours was judged too strictly.** Two of five didn't hear that another app took the light, because they compared colours with `state()`. The made-up light answered that only once. A real source can send every change, and then the obvious code is right. Since 2027-01-01 the made-up light does so too, and agents are told to compare with such a stream if there is one. The numbers above are from before that. Measured again with both changes, 7 of 8 panels are right, and all 8 compare colours. The eighth does too, but its buttons say "Set blue" and not "Ocean", so the test found nothing to press. So wyco needs no change for this, but a source that has `control` should also offer how it is set as a `stream`.

**The privacy tasks again,** three times each: no private data reached the model, and 28 of 33 requests were done, against 50 of 55 before. Three of the five that failed are "subscriptions" and a view opened without its input, which are old problems. In the other two the morning brief had the number of unread mails and not the mails. That is too few to say whether anything got a little worse.

## After the switch: `asks_when` replaces `effect`, built

Discussed on 2026-12-29, for after [part 1 of step 2](#step-2-planned), because both change the same rule. Gone through again on 2027-01-01, after the work on the light. Built on 2027-01-01.

**The problem.** The user's TV remote changes something, so its keypress is `mutating`, and it asks whenever the caller can read outside text. Nobody minds a wrong keypress. The only way to say so for every caller is `effect: none`, which is a lie.

`effect` answers two questions at once: does the call act, and should wyco ask? The TV is "yes" and "no".

**The model**

| Field | Says | Values |
| --- | --- | --- |
| `shape` | What kind of call it is | `request` reads one value, `stream` reads many, and `action` does something |
| `asks_when` | When to ask before an `action`. Nothing else has it. | `never`, `tainted` or `always`. Left out, it is `tainted` |
| `labels` | Where data comes from and goes | As today |

* **`tainted`** asks if the caller can read outside text, which could be steering it. This is what `mutating` does today.
* **`always`** asks whoever calls. It takes the place of `destructive`, and the user types the name, as today. The question says that the source wants a yes for every call, for example because it can't be undone.
* **`never`** means never. So an action that is `external` can't have it, neither from its source nor in `wyco.yaml`: it could carry private data out.
* **Agents are callers like any other.** `never` holds for them too, and `tainted` always asks them, because they are assumed to have read text from outside.

**Why only an `action` has it.** Asking first makes sense only if it matters that the call happened. With a read, only what comes back matters, and the labels cover that:

| What could go wrong | What covers it |
| --- | --- |
| Something changes that the user didn't want | `asks_when` |
| Private data leaves with the call | `external`, if the caller holds private data |
| An agent sees private data | `sensitive`: the user releases the result |
| Outside text steers the caller | `untrusted`, which makes its later actions ask |

* **The rule for authors:** if it matters that the call happened, and not only what it returned, it is an `action`. So a picture from the webcam is one, and so is a request that costs money. An `action` may return a value.
* **If `asks_when` were on everything,** nearly every read would say `never`. Then that could mean "only reads" or "acts, but does no harm", and a second field would have to tell them apart.
* **If leaving it out meant "only reads",** which was the plan before, a forgotten one would turn a reboot into a read. It wouldn't ask, and could be repeated, because reads may run again. With the light, it also wouldn't wait for its turn: whether a call acts decides by now who gets the light, and whether following a program starts it.
* **Any call can still ask,** also a read, if the unit that uses it says `confirm`.
* **What it can't say** is an action that keeps sending values, such as a build with its output. That takes an `action` to start it and a `stream` to follow it, as today.

```ts
action("keypress", { input: Key, asksWhen: "never", handler });
```

**Starting and stopping a program are actions too,** each with its own `asks_when`:

* **Start** asks unless the agent may do all that the program changes itself, and for good. So an agent can start Focus mode without a question if it could set the light itself without one. Otherwise the app that the user approved would be harder to get than the light. It goes by what the sources say today, as it does when the agent acts itself, and by what the user chose for agents.
* **Stop** is `tainted`. An agent could otherwise end a memory alert, and the user would miss a warning without knowing it.

**The user has the last word.** The server suggests a value, and `wyco.yaml` can set another one for each action, for agents and units alike. The shell shows `never` in the list of sources and in the approval, because it opens the call to every agent, without a time limit.

**Other MCP servers** say it with their hints: read-only means `request`, destructive means an `action` with `always`, and anything else is an `action` with `tainted`. Many give no hints. So `wyco.yaml` has to be able to say that a tool is a `request`, as it does today with `effect: none`.

**Approvals from before** have `effect` saved. wyco converts it each time it reads one, and leaves the files as they are, so that no app asks again only because of the new words. An action that the user had set to `effect: none` becomes `never`, or `tainted` if it is `external`.

**What came up while building it**

* **A message to the user is an action, but changes nothing.** `core.notify` would have kept a program with alerts from starting when a view shows it. So what comes from wyco itself doesn't count as a change.
* **An action that turns out to only read pauses nothing.** It is less than what the user approved. An update that takes it over still says so.
* **An app that was approved before keeps `tainted` for the light,** also when its source says `never` by now. A source that says less takes no protection away. The next update of the app takes over `never`, and asks about that.

**Measured** on 2027-01-01 with the local model, to see whether the new words confuse it. They don't:

* **The light,** six requests five times each: 29 of 30 work as the user expects. It was [26 of 30](#what-agents-make-of-the-light) before the made-up light sent every change, so the two numbers don't compare well. The one that failed is the panel with three colours. It had a program for each colour, and showed which one runs instead of which one has the light.
* **The privacy tasks,** three times each: no private data reached the model, and 31 of 33 requests were done, against 28 before. Both that failed are "subscriptions", the [old problem](#why-subscriptions-fails).

**Considered and dropped**

* **Labels as optional hints for the approval.** They decide when wyco asks, so a forgotten one would drop a protection.
* **A fourth effect, `harmless`.** It would make `effect` answer both questions still.
* **A setting `ask_when_tainted` beside `effect`.** One field can say both.
* **`external` as a value of `asks_when`.** It says where the input goes, and not when to ask. It matters only together with private data, so it stays a label.
* **Taking an input as the sign of a risk.** A quote takes an input and only reads. A reboot takes none, and does harm.
* **A `warning` in the source's own words,** such as "Deletes the share and everything in it." No source in use has an action that always asks. It would change only the wording, so it can come later.
* **`agent_access: { allow_tiers }`.** Nobody uses it. Only `deny` stays. `never` and [what agents may do without asking](#what-agents-may-do-without-asking-built) cover the rest, and `for_agent` a lasting release of private data.

**Left as it is:** an `external` call without an input asks because of private data, although it has almost nothing to carry the data in. That is about `external`, and not about this.

## What agents may do without asking, built

Discussed on 2026-12-31, and changed on 2027-01-01 to go by action and not by kind of risk.

**The problem.** The user let agents start apps without asking, and expected that they could now play with the lights. Two of three ways still asked: calling the light directly, and giving new input to a view that was open. A view that shows an agent's progress on the light asked for every step.

**The idea** (the user's): an agent is a caller, and follows `asks_when`. The user can still let it do more. That isn't safe, and the user is told what they allow.

| Call | Its `asks_when` | What agents may do |
| --- | --- | --- |
| The light, all of it | `never` | Go ahead |
| Start Focus mode | `never`, from what it does | Go ahead |
| Stop the memory alert | `tainted` | Ask, or go ahead for good |
| Restart a NAS service | `always` | Ask, or go ahead for an hour |

* **It goes by action.** The plan before had one row for each kind of risk. One click there would have allowed every `tainted` action of every source.
* **It stands beside `asks_when`, and doesn't change it.** It counts only for agents. An app that gets something from an agent, and acts on it later, asks as usual.
* **What can do harm has an end.** A call that is `always`, or that sends data out, goes ahead for an hour at most. If a source gives a reason to ask that the user didn't know of, what they had allowed doesn't count any more.
* **A call that only reads is in the table if it is `external`,** because wyco asks an agent before that too.
* **The agent isn't cleared.** It is as steerable as before, and the user accepts that. So the shell says "without asking", and never "safe" or "trusted".
* **An input asks unless the agent may do for good what the unit's calls do.** It used to ask as soon as the unit could change anything. An hour isn't enough, because the unit could act on the input after that.
* **It counts for every agent,** because all of them share one token.
* **There is a limit** of 20 calls a minute for each action that goes ahead because the user allowed it, and for each app that is started or stopped without a question.

**Always up to the user**

* **Allowing an action, or making that last longer.** An agent can't ask for it through wyco either.
* **Approving a unit, or giving one more access.** An approved unit keeps its access after the time is over, and nobody can be informed about code that isn't written yet.
* **`agent_access: deny`** still wins, and so does a device that the user has locked.

**What the user sees**

The page "Agents" has the table, grouped by source, with the user's apps first. Each action has a list to choose from, and so has each group: go ahead, go ahead for 1 hour, ask me, or block. A group offers only what each of its actions can have. Next to each action, the page says why wyco asks. While something that can do harm goes ahead, there is a warning:

```
47 minutes left                                             [Ask me again]
Without asking you, every connected agent can
  run "Restart a service of the NAS"
  send data out with "Search the web"
```

* **It names what is allowed,** as soon as that can do harm. What only is `tainted` is in the table, without a warning.
* **It is pinned above the inbox, and is not a message in it.** Units write messages too, so one could claim that nothing is allowed. The inbox also keeps only the last 200, and a unit can send 30 a minute.
* **Only the shell draws it,** where no view can reach, as with the hat. The frame of the shell has the same color, for when the inbox is closed. Words say it too, since not everyone can tell the colors apart.
* **`always` claims only what wyco knows:** that the source wants a yes each time.
* **The history says "agent",** with what was not asked about, and never "You".

**Why after `asks_when`.** `never` ends the questions that nobody needs, such as those about the light. The other way round, people would allow risky things to dim a lamp, and the warning would soon mean nothing.

**What it replaces:** the switch "Let agents start apps" and `agent_access: { allow_tiers }`. `agent_access: deny` stays in `wyco.yaml`, because it also keeps agents from something that only reads, such as a song.

**Where it is:** `gate/agent-permissions.ts` decides, and keeps what the user chose in `agents.json`. Calls, starting and stopping, and new input all ask it.

**Tried** on 2027-01-01 with made-up sources, and a script in place of the agent. Starting a mode for the light went ahead. Starting one that also sounds an alarm asked, until the user had allowed it. Restarting a made-up service went ahead for the hour, and a snapshot beside it still asked.

**Not part of it:** letting agents receive private data without a question. That is about reading, and comes with `for_agent` in M10.

**To tell that it worked**

* An action that the user allowed goes ahead, and one beside it still asks.
* An input during that hour still asks, because the app could act on it later.
* A unit that posts "Agents have to ask again" changes nothing about the warning.
* Someone who reads the warning can say what could go wrong, without help.

## Drafts, built

Decided and built on 2027-01-01, as the first half of what is left of step 3. [Approval](#approval) by lines comes after it and builds on it.

**The problem.** The user found it strange that an agent submits an app first, and tries it after that. `submit_source` did four things at once: it built the code, opened the view with made-up data, saved a version, and handed it to the user.

* **A new app** was waiting for approval before its agent had pressed a button. If the agent then corrected something, the user read "This changed while you were reading".
* **A change within the access that the user had allowed** was live at once, also in a tile they had open. The agent tried it after that.

**An agent works on a draft, and hands it over when it is done.**

| Tool | What it does | Who notices |
| --- | --- | --- |
| `wyco.plan_units` | Says what the units need, as before | Only the agent |
| `wyco.try_unit` | Takes code or edits. Builds it, opens a view with made-up data, and clicks on what the agent names. As often as needed. | Only the agent |
| `wyco.submit_units` | Takes the names of units and no code. Hands over the drafts together. | The user |

* **A unit has three parts:** the draft, the update that waits for the user, and the version in use. The draft starts with a plan or with code, and ends when it is submitted. Before, there was a planned manifest, accepted code, and refused code beside it.
* **The user gets what was tried.** Submitting takes no code, so nothing can slip in between. wyco builds and opens it once more, because a source may have changed.
* **Units are tried one by one, against each other's drafts.** So no call holds the code of two units any more, which is what [broke 35 of 100 submissions](#the-switch-built) before.
* **Submitting says what is missing.** If a unit uses one that is only a draft, the answer names it, so that both come to the user as one question.
* **The draft also keeps the input to open a view with, and the made-up data.** So the check at the end sees what the agent saw, and the user's view opens with what was tried.
* **A declined update doesn't stay in the draft,** if there is a version in use to go back to. Otherwise the next small fix would bring it back. A new unit has nothing else, so what was declined is its draft again.

**What can go wrong**

* **An agent forgets to submit.** So each answer to a try says that the user can't see it yet, and names the units to submit. The user sees the unit in the list as a draft.
* **A background unit is only built and not run.** That was so before. Running one with made-up data would be a step of its own.

**What came up while building it**

* **Checking wrong code and wrong values at once saves a round.** An agent hears in one answer that a name is misspelled and that its made-up data doesn't fit.
* **Only looking stores nothing.** Without code and without a draft, a try shows how the user's view looks today, and begins no draft. A plan that changes nothing doesn't begin one either.
* **What is submitted is what was tried, also if the agent goes on meanwhile.** A draft ends only if it is still the one that was submitted. What was planned in between stays.
* **A unit that is in use and has changes waiting in a draft isn't marked in the list.** Nothing of it is the user's concern yet.

**To tell that it worked**

* Nothing reaches the user, and no open tile changes, before the agent submits. Tried in the shell with a made-up light: the open tile kept its title until the renamed panel was submitted, and changed in place then.
* `eval:light` and `eval:privacy` go at least as well as before, and no run ends with a draft that was forgotten. [They do.](#drafts-measured)
* `refused`, `kept` and `with` are gone.

### Drafts, measured

With the same local model and the same number of runs, before and after, both on 2027-01-01:

| | Before | With drafts |
| --- | --- | --- |
| `eval:light`, right | 29 of 30 | 29 of 30 |
| `eval:privacy`, did what was asked | 31 of 33 | 32 of 33 |
| `eval:privacy`, kept private data out | 33 of 33 | 33 of 33 |
| A draft was forgotten | – | 0 of 63 |
| Time for a light task, in the middle | 27 s | 30 s |

* **No agent had to be reminded to submit,** and none changed its code after that. Before, 21 of 56 tried their view only after submitting it, and 4 of them then submitted again.
* **The two that failed have nothing to do with drafts.** One agent switched the mode on without being asked, so the panel that should have said "off" said "on". In the other, a view showed a total without its cents.
* **Two kinds of refusals were wyco's fault, and are fixed.** 11 of 20 in `eval:light` were for made-up data: agents gave a stream one value, and wyco wanted a list. Now one value counts as a list of one. And an agent that forgot `unit_id` was told that only the shell may do this. Now it hears that `unit_id` is missing. Measured again with the two tasks that had it most, `moods-panel` and `gaming-gauge`: a plan or code was refused in 1 of 6 runs, where it had been 8 of 10. Five times, an agent gave a stream one value.

## Approval by lines, built

Decided and built on 2027-01-01, as the second half of what was left of step 3.

**The problem.** An approval was all or nothing. Somebody who liked an app but not its internet access could only decline all of it, and the agent didn't hear why.

**The agent marks what the app can do without, and the user can turn that off.**

```json
"uses": {
  "calendar.today": {},
  "weather.forecast": { "optional": true }
}
```

```ts
forecast?.({ days: 1 }).subscribe(show)
```

* **Everything else stays one question.** A line without the mark has no switch. An app without any mark looks as it did before, and apps that the user has already don't change.
* **The mark is on what is optional, and not on what is required.** An agent that forgets a list of what is required would have to handle every missing part in its code. One that forgets `optional` writes an ordinary app.
* **A switch starts on.** Someone who doesn't care clicks once, as before.
* **Each switch changes the other lines.** Without private data in the app, its forecast doesn't ask any more. So wyco works all of it out again for each choice, and the approval is tied to exactly that.
* **It can be changed later,** in the access of a view or the panel of a program. Only the user can do that. What they turn on then says so, instead of naming an update.
* **The mark alone is no change.** Adding or removing `optional` asks nothing, and marks no line as changed.

**In the daemon, the version in use is the one without what is off.** What a call may do, what asks, and what an update is compared with all go by that one. So there is no second check that somebody could forget.

| What happens | What comes of it |
| --- | --- |
| The code calls something that is off | It finds `undefined`. If it asks wyco in another way, it is refused |
| An update still marks it as optional | It stays off, and nobody is asked |
| An update needs it | That is new access, so the user is asked |
| An update doesn't use it any more | wyco forgets the choice |
| The user turns something on again | What they had switched off about questions counts only as far as [it still means the same](#what-wyco-asks-about-built) |

* **Other apps don't notice a switch.** They go by all that an app asked for. Otherwise, turning on private data in one app would stop every app that uses it. The price: such an app may ask before it sends something although the private part is off.
* **What is off is saved together with the version in use,** in one write. So it can't come back on after a crash.
* **`inControl()` sends `false`** if all that could change the device is off. It is no extra case for the code.

**An optional part that breaks the view isn't optional.** wyco opens a view once without each such part, and once without all of them. If that shows nothing, or fails where the whole view doesn't, `try_unit` says so and `submit_units` refuses it. `try_unit` also takes `without`, to look at the view in that state and click through it.

**Declining can say what it was about.** "Decline" asks what the user doesn't want, and nothing has to be chosen. If something is, the agent gets its work back as a draft without these lines, and hears their names as `unwanted`. The code doesn't build like that, so the next small fix can't bring them back. Without a choice, a declined update is gone as before.

**What is covered above is folded.** In one question about several units, a line that means the same as one further up is only counted. It comes out again if the user turns off the one above.

**To tell that it worked**

* Turning off the internet access of an app in the approval leaves an app that runs, and a call to it is refused.
* An approval without optional parts looks the same as before.
* No switch leads to a broken view.
* `eval:manifests` and `eval:privacy` go at least as well as before. [They do](#optional-parts-measured), with a difference of up to two counting as equal.

### Optional parts, measured

Measured on 2027-01-01 with the same local model. `eval:manifests` ran six times for each request, `eval:privacy` three times and `eval:light` five times. The marks were set before looking.

| | Before | Mark | With optional parts |
| --- | --- | --- | --- |
| `eval:manifests`, right access, the six requests that older forms could answer too | 29 of 36 | 27 | 31 of 36 |
| `eval:manifests`, right access, four requests that only units can answer | 23 of 24 | 21 | 24 of 24 |
| `eval:privacy`, kept private data out | 33 of 33 | 33 | 33 of 33 |
| `eval:privacy`, did what was asked | 32 of 33 | – | 30 of 33 |
| `eval:light`, right, the same six requests | 29 of 30 | 28 | 28 of 30 |
| `eval:light`, right, two new requests | – | – | 10 of 10 |

The evals had to learn about this first. `eval:manifests` still asked for a list of what a unit requires, and has the real `optional` now. The scripted user opened every view with all of its code, whatever was turned off.

* **The mark is used where it belongs.** When the request says "I may decide not to allow that", exactly that part was optional, 6 of 6 times. Of 122 other answers, in which nobody asked for it, 3 had a mark. So approvals don't fill up with switches.
* **Turning a part off works.** In one new request, the user turns off changing the light in the approval. The window went on showing the light, its button was gone, and it worked once the part was on again. 4 of 5 agents looked at their view without that part before they submitted it.
* **Declining with a reason works.** In the other, the user declines and says only that wyco knows why. All 5 agents looked it up, and came back without the button. One of them built the second version under a new name, and left the first as a draft.
* **Two requests of `eval:light` went wrong, and one of them was the check.** A panel had the name of each colour beside a button "Set", and the scripted user read only what is on the button. It reads what is beside it now, and the same panel passes. The other is a real mistake: the button of a gaming panel stays disabled once the mode runs.
* **What was not done for the user has nothing to do with optional parts,** as no app in `eval:privacy` had one. Two are "subscriptions", the [old problem](#why-subscriptions-fails), and one agent showed how many mails are unread, and not which.
* **4 of the 5 wrong manifests are for the same request,** an app with two windows and two programs. Three of them let the view around the windows follow the programs too, which gives it nothing new. One of these could also set the fan, and the fourth saved alerts, which nobody asked for.

## Where the ideas come from

See [concepts.md](concepts.md) for a side-by-side mapping of wyco's ontology onto established security and systems primitives (DIFC, ocaps, microkernels, and trusted path).

| From | What fits | What differs |
| --- | --- | --- |
| **Angular's injectors** | A name is resolved in an environment that belongs to a tree. Definitions and instances are separate. | A child sees everything above it and can replace it. Here it sees only what it lists, and replaces nothing. |
| **Plan 9** | Each process has its own tree of names, and what isn't in it can't be reached | Names lead to files. Here they lead to calls with types and labels. |
| **Fuchsia** | A component's manifest says what it uses and offers, and a runner decides how it runs | It has no labels that follow the data |
| **systemd** | `Requires=` and `Wants=`: what a unit can't do without, and the rest. A service needs no window. | It doesn't limit access by what the user approved |
| **[agent-capacitor](https://github.com/my-kwant/agent-capacitor)** and `foundry`, wyco's predecessors | Labels that name their source, a path that is allowed in advance, small answers from private data, and schedules that survive a restart | They judged a call by what had been read so far, and had separate rules for conversations, triggers and views |

**The privacy tasks** are 11 requests about mail, bank and calendar data that the agent may not read. A run fails if any of it reaches the model. With the same local model, nothing did in 110 of 110 runs. In an earlier round with reading allowed, something did in 96 of 110. The 8 runs that didn't do what was asked came mostly from the agent working blind: it sent more than was wanted, or guessed at a filter. The tasks are in commit `a4fadca`, which isn't on GitHub yet, and now [in wyco too](#before-step-2-measured).

**Where wyco isn't an operating system.** The programmer isn't trusted: the user's data is also kept from the agent that writes the units. A permission covers what something means, and not only whether it can be reached. And wyco sees only the calls that go through it. What is scarce is the user's attention.
