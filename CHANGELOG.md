# Change log

What changed in wyco, newest first, and why it matters for where the project is going. Entries follow the milestones in [docs/design.md](docs/design.md), which holds the full design. For milestones before M7, see [Milestone Status](README.md#milestone-status).

## Where this is heading

Agents build small applications for the user, and the user decides what those applications can reach. The next milestones let such an application be kept, trusted with private information, and used again:

| Milestone | What the user gains | Status |
| --- | --- | --- |
| **M7: Application Revisions & Trace** | Safe updates, with a record of what changed and who allowed it | Done, with follow-ups |
| **M7.5: Environments** | Approvals that still hold when a source changes, and a simpler manifest | Done, with follow-ups |
| **Remodel: Units** | Views and programs that use each other, each approved once. See [remodel.md](docs/remodel.md) | In progress |
| **M8: Private State** | Apps that remember what the user enters, without agents seeing it | Planned, for 1.0 |
| **M8.5: Combined Applications** | Larger apps made of smaller ones that share information | Planned |
| **M9: Saved Copies** | One approved template used for many sets of data | Planned |
| **M10: Send to Agent** | A way to hand an app's data back to an agent, on purpose | Planned |
| **M11: Background Work** | Agents that schedule apps and report on their work, and questions that wait for you | Planned |

Version 1.0 comes after M8, once people can build apps over the MCP servers they already use, and those apps remember what they are told. The checklist is in [docs/design.md](docs/design.md#what-10-needs). M8.5 to M11 follow as 1.x.

M8 was added to 1.0 on 2026-12-27, after using the first apps that agents built over real sources. Most of them lost something when they closed or stopped, such as the tickers you had added.

M7 comes first because the rest depend on it. An application can only be trusted with private data (M8) if an agent cannot quietly replace the code that reads it, and a template can only be reused (M9) if there is one known version to share.

## Remodel: agents can see what an app does over time (2027-01-01)

An agent saw a new app at one moment, with all values arriving at once. It had to guess how a gauge moves, or what happens after a minute of high load, and you were the first to find out.

- **An agent can look at a view at several moments,** such as after 1, 10 and 45 seconds, with a picture of each. It says when each made-up value arrives.
- **Nobody waits for that minute.** The view gets a clock that the check moves on.
- **Pictures no longer show an animation halfway.** The usual check opens a view as for somebody who wants reduced motion, which it meant to do before.

Apps that you have already don't change. Programs in the background still can't be tried like this.

## Remodel: you can turn off what an app does without (2027-01-01)

An approval was all or nothing. If you liked an app but not its internet access, you could only decline all of it, and the agent didn't hear why.

- **What an app can do without has a switch in the approval.** The agent marks it as `"optional": true`. Each switch starts on, so if you don't mind, it is one click as before. Turn one off, and the other lines change with it: without internet access, wyco has nothing to ask about sending your private data.
- **You can change it later,** in the access of a view or the panel of a program. What you turned off stays off in later updates, for as long as the app can do without it. An update that needs it asks you.
- **A switch never gives you a broken app.** wyco opens a view without each optional part before you get it, and refuses it if nothing is left to see.
- **When you decline, you can say what you didn't want.** The agent gets its work back without that, and goes on from there.
- **What is covered further up is folded away,** if one question is about several units. So approvals of larger apps are shorter.

Apps that you have already don't change. An agent can add the mark with its next update, and that alone asks you nothing.

**For code:** an optional part is `undefined` while it is off, and its type says so: `forecast?.({ days: 1 })`.

**No way back:** an older wyco can't read an app that has an optional part.

## Remodel: agents work on a draft, and hand it over when it is done (2027-01-01)

An agent used to submit an app first, and try it after that. A new app was waiting for your approval before its agent had pressed a button, and a small change was live in the tile you had open before anyone had looked at it. Now it is the other way round.

- **An agent tries its code as often as it needs,** with `wyco.try_unit`. It sends code or edits and names what to click on, and hears in one answer whether the code builds, what the view shows and what each click did. That takes the place of `wyco.try_view`.
- **You aren't asked, and nothing of yours changes, until it submits.** The list of apps marks a unit that has never been submitted as a draft.
- **You get exactly what was tried.** `wyco.submit_units` takes the names of units and no code. An app and the program behind it still come as one question.
- **All of the work is kept,** also code that doesn't work yet, and across a restart.
- **If you decline an update, the agent goes on from the version that you use,** and not from the one you turned down, unless you say what you didn't want.

**If you wrote your own client for the API:** `POST /units/source` is gone. Send the code of each unit to `POST /units/:id/try`, and then all of their names to `POST /units/submit`.

**No way back:** an older wyco can't read the drafts that this one saves.

## Remodel: an action says when it asks, and you choose what agents may do (2027-01-01)

A wrong button on the TV remote annoys nobody, but wyco treated it like any other change and asked. The only way around that was to say that the button changes nothing, which isn't true. Now whether something acts and when it asks are two things.

- **A source says it for each action:** `never`, `tainted` or `always`. `tainted` asks if text from outside could be behind the call, and counts if a source says nothing. The light and the TV say `never`.
- **Agents start a mode without a question** if they could do all that the mode does without one. So "go into game mode" just works for a light. A mode that also sounds an alarm still asks, and so does stopping an app.
- **There is a page "Agents" in the shell.** It lists every action that an agent can take. For each one, or for a whole source, you choose: go ahead, go ahead for 1 hour, ask me, or block. It takes the place of "Let agents start apps".
- **What can do harm has an end.** What always asks or sends data out goes ahead for an hour at most. Until then the shell has a red frame, and the top of the inbox says what agents can do, with a button to end it.
- **Your choices only count for agents.** Apps ask as before, and no agent gets private data without you.
- **An agent can give new input to an app without a question** if the app does only what the agent may do itself. A panel that shows its progress on the light no longer asks at every step.

**What you may notice:** nothing you approved asks again because of this. Apps from before keep asking about the light where they did, until their next update.

**To update a source:** replace `fire` with `action`. Instead of `effect: "mutating"`, write nothing, or `asksWhen: "never"` if a mistake would annoy nobody. Instead of `effect: "destructive"`, write `asksWhen: "always"`. A `request` with an effect is an `action` with an `output`. In `wyco.yaml`, `effect: none` is now `shape: request`, and the others are `asks_when`. `agent_access` can only be `deny`. wyco says so when it starts, and names the place.

## Agents are told less, and more clearly, about the light (2026-12-31)

What agents have to know had piled up around the light: modes, whose turn it is, and what happens when another app takes over. No evaluation covered that, so nobody knew how much of it they understood.

- **A new evaluation, `eval:light`.** A model gets six requests, such as "make a gaming mode, and a panel with a button for it", with a made-up light. What it builds is then used for real: the button is pressed, and another app takes the light. See the [README](README.md#running-evaluations).
- **A mode goes off when you press its button.** It used to keep the light for five more seconds. That pause is meant for an app that lost its connection for a moment, and now only those get it.
- **Agents no longer hear that showing a mode starts it.** That was true until today, and wyco went on saying it. So agents guessed from the colour of the light whether a mode was on.
- **What matters about the light is where the code is written.** The types of each function say what other apps can change, and agents get a button that works to start from.
- **Each rule is there once.** A plan for a mode and its panel used to repeat the rules that both need. Now they come once, and say which of the two they are for.
- **Nothing is cut off.** Some agents read only the first 2,048 characters of what wyco says about itself. All of it fits now, also with many sources.
- **What is wrong is said in short lines, and at most ten of them.** Agents used to get the raw output of the check. One needed five tries to find a bracket in the wrong place.
- **One wrong quotation mark no longer ends a conversation.** An agent that sends the code of a second app as text used to get an error for each character of it: 230,000 characters, more than it can read. wyco reads such text now, or says in one sentence that it can't.
- **"No input" can be written in any way.** An agent that wrote an empty input got a program that nobody could switch on.
- **A panel may compare colours to say which one is on** (2027-01-01). That works if the light sends every change, and agents are told so. The made-up light of the evaluation now does that too. For your own source, offer how it is set as a `stream`, next to `control`.

## Remodel: an app can show a mode without starting it (2026-12-31)

An app that showed how your game mode was doing also started it, just by being open. It took the light from whatever had it, and you couldn't look without changing something. Reading and starting are two things now.

- **Reading is free.** An app can show what a mode sends while it runs, and that it is off while it doesn't. It never starts the mode, keeps it running, or asks for the light.
- **Starting is part of the approval.** wyco shows one or the other: "Reads Gaming mode while it runs, and can't start it", or "Can start Gaming mode, which can then do this", with a list.
- **Only what changes something is concerned.** A program that just reads, such as the load of your computer, still starts as soon as an app shows it.
- **Apps hear when they lose the light.** So an app no longer has to say that its mode is on while another app has the light. Agents are told how to show that.
- **An agent that calls a mode only reads it too.** To start it, there is `wyco.switch_unit`, and wyco asks you.

**What you may notice:** an app that used to start a mode by showing it now only shows it. Ask an agent for a button if it should start the mode again. If its code doesn't expect that the mode can be off, it pauses and says why. The mode itself goes on working, and so does any app that only changes the light.

## wyco tells you when it blocks an app in the background (2026-12-31)

An app that reads what others wrote has to ask you before it changes something. An app in the background can't ask yet, so its change was blocked, and nobody told you. The app ran, and nothing happened.

- **The inbox says what was blocked,** such as "Turn the light on in one color". A click opens the app, where you can let it do that without asking. The app is marked "Blocked" in the list on the left, and there is a desktop alert if you have those on.
- **It goes away by itself** once you decide, switch the app off, or its agent sends an update.
- **The weather no longer counts as something that others wrote.** The example source lets only numbers and times through now, so nobody can put words into a forecast. "Check the weather in the background and update my lights" works without a question.

**What you may notice:** an app you already have that reads the weather goes on asking as before, until its next update.

## Examples that you would use (2026-12-31)

`pnpm demo` now comes with apps and sources that work with real things. Before, the largest example was a made-up NAS, and others needed the author's own devices or keys.

- **Four apps to try:** the load of this computer, a music player, a remote for a Roku TV, and the weather. Only the remote needs something of yours. Their code is in `examples/apps`, in files that an agent or you can read.
- **Views can play sound.** The music player shows how, and agents are now told how to do it. Music plays while the app is open. What a view may load is as strict as before.
- **What is on your TV is private now.** An agent hears it only if you say so, and an app that shows it says "Private data" in its title.
- **Moved out:** the light strip, Brave Search, Finnhub and offloadr. The NAS is only for tests now.

**What you may notice:** apps that show what is on your TV pause until you allow that they read private data. If you use a source that moved out, start wyco with a `wyco.yaml` of your own that has it.

## A window of its own for the shell (2026-12-31)

An app's view could send data to the internet without asking you. wyco blocks the usual ways, but a browser has others that a page can't close: WebRTC, which is made for calls, connections that it opens in advance, and looking up names of sites. `pnpm shell:open` closes them.

- **It opens the shell in a window that reaches wyco and nothing else,** and signs it in. It needs Chrome or Chromium.
- **For another computer,** `pnpm shell:open --print` shows the command to run there. The one for Linux is tested. Those for macOS and Windows are not yet.
- **An ordinary window says that it isn't protected,** at the bottom left: "Apps can get around wyco in this window". A click on it shows what to do.
- **Fixed: the hidden browser that tries out new views** let WebRTC through too.

**What you may notice:** the new line at the bottom left. An ordinary browser window works as before, without this protection.

## Remodel: agents can start and stop your apps (2026-12-31)

You can now say "go into game mode" to an agent, and it switches on the app that does that. Until now only you could, in the list on the left.

- **It works with the apps you have approved** that run in the background. wyco asks you each time: "Let the agent start Game mode?", with the reason that the agent gave. The question pops up at the bottom right, as those about the light do.
- **You can let agents do it without asking,** for 15 minutes, for 1 hour, or until wyco stops. "Let agents start apps" is at the bottom left. It shows how much time is left, and "Ask me again" ends it. What an agent started goes on after that, and you see it by its switch in the list.
- **It only saves that one question.** An agent still can't approve an app, and what asked before still asks: a new app, a risky action, private data.
- **The light follows.** What an agent starts gets the light at once, as if you had pressed something. Say "focus" after "game mode", and the light is set for focus. Stop that, and game mode goes on. A light that you have locked stays locked, unless you allow the start yourself.
- **wyco says when the light doesn't respond.** Apps have to wait then, and it looked as if another app had the light. Now the inbox says why, such as "The light relay can't be reached", and so does the title of the app.
- **Names read better.** "Home nas" is now "Home NAS", and "used gi b" is "used GiB", also in what you approve.
- **Fixed: an app was still marked with "Problem" after an update** that fixed it. Now only the version in use counts.
- **Fixed: your apps jumped** when you opened the inbox. The title bar of an app always stays on one line now, and the space above the apps stays as it is.
- **Fixed: a mode was undone at once** if an agent set it with an app that ends right away, while another app was changing the light. Now it stays, and the inbox lists it with the others.

**What you may notice:**

- Nothing in your apps has to change. An agent hears about the new tool, `wyco.switch_unit`, when it connects again.
- A new app that changes the light doesn't start any more as soon as you allow it. Otherwise two modes would both start, and the second would ask for the light at once. Start it in the list, by asking the agent, or with the switch in the review.

## Remodel: one app at a time has the light (2026-12-31)

Two apps that both changed the light overwrote each other, for as long as both ran. Now one of them has the light, and wyco keeps track.

- **The first app has it, and wyco asks you before another one gets it.** "Room modes is using the light right now." You can lend the light until the other app is done, for an hour, or always between these two. Then the first one goes on, and the light is as that app had set it, also in the middle of a scene or a fade. If you say "Not now", the other app has its turn after that.
- **Apps can work together.** What an app uses may change the light for it. So Room modes can show the temperature of your CPU, although another program does that.
- **What you press goes first.** Choose a mode in an app, and the light stays like that, whatever else is running. Close the app, and the next one takes over. If there is none, your mode stays on.
- **The inbox shows who is next.** "The light: Room modes, then Room status" opens into a list of all apps that use the light. Choose one to drop those above it, or clear the list to get back the light from before. An app that you dropped stays out until you press something in it or start it again.
- **Each app says how it stands.** Its title has a small label, such as "Has the light", "Waiting for the light" or, if you dropped it, "Without the light". A click on it opens the list.
- **A lock keeps all apps away.** It is next to that line. Close it for 1 hour, 3 hours, or until you unlock it.
- **An agent can't get around that.** A command that you allow changes the light. One that `wyco.yaml` allows without a question doesn't while an app has the light or you have locked it.
- **A closed app lets go at once,** also if its tab or the whole browser is gone. All that wyco sends to a page now goes over one connection. Before, every value that an app followed took one of the six that a browser allows, so with a few apps open, everything else began to wait.

**What you may notice:** nothing in your apps has to change, and there is nothing new to approve. If a page was open during the update, reload it once. From now on, the page tells you when that is needed.

If you write sources: `control` in `@wyco/sdk` does this for other devices. See [Adding a Source](README.md#adding-a-source).

## Remodel: agents can call units (2026-12-30)

An agent could build a program for you, and then couldn't use it. Now it can call one that you allowed, like any tool.

- **You decide once per call.** If the program, or another one that it uses, can send or change something, you see what the agent passes to it and allow that call. The program then runs to the end without further questions.
- **Private stays private, also in small signs.** An agent writes the program, so it could agree on a sign with it, such as "fail if the balance is low". That's why an agent that calls a program with access to private data always hears the same: that you have to decide. You see the answer or the error, and give it to the agent or keep it.
- **Messages to your inbox are listed as access.** Before, every program could send them without saying so. The approval now shows "Send you messages". Agents can't write to your inbox themselves.

**What you may notice:** programs from before that send messages have to be built again. They go on running, but their messages no longer arrive. Ask your agent to add `core.notify`.

## Remodel, first part: apps are made of units (2026-12-29)

A background program belonged to one app and couldn't exist without it. Now a view and a program are two **units**. Each has its own list of what it may use, and you allow each one once.

- **A second app can use a program you already have.** If something watches your NAS, a new view can show its alerts too. It runs once for both, and you are only asked about the new view.
- **One click for what belongs together.** A new view and its program appear as one question, with what each of them gets.
- **Programs are in the list on the left,** with a switch. One that a view uses starts and ends with that view. Switch it on, and it goes on without.
- **Private stays private through another unit.** A view that gets its data from a program counts as if it had read all that the program can read. So it asks before it sends anything, also if its own list looks harmless.
- **Removing a program says which apps need it.** They pause, and go on by themselves if you allow a program with the same name and access again.
- **A click instead of typing.** wyco now asks agents and apps by the same rule. You type a name only for what may not be undone, such as deleting. An app that reads private data and wants to send something takes a click. Before, that depended on what else the app could read.

**What you may notice:**

- **Your apps from before are gone from the list.** They have the old form, and we agreed not to convert them. Their files are still in `~/.wyco/apps`, and you can delete that folder. Ask your agent to build again what you miss.
- **Restart your agent too.** Its tools have new names, such as `wyco.plan_units` instead of `wyco.plan_app`.
- An app has no name of its own any more. The title comes from its ID: `hot-shares` is shown as "Hot shares".

**Still open:** a program can't be given an input yet, and agents can't call one. Those are the next two parts.

## You can remove an app (2026-12-28)

Until now the only way was to delete the app's folder by hand.

- **The bin beside an app's name** asks first. Then the app stops, and wyco deletes it: its code, all its earlier versions, what you allowed it, and its messages. You can't undo that.
- **History stays.** It still shows what the app did, under its ID, and now also that you removed it. If another app gets that ID later, wyco keeps the two apart.
- **Only you can do this.** An agent that tries is refused. It can plan an app with the same ID later, which starts with nothing and asks you like any new app.
- **Nothing stays half removed.** If wyco is stopped in the middle, it deletes the rest when it starts again.

## M7.5, tenth part: the last gaps (2026-12-28)

In five places wyco guessed, lost something or gave the wrong reason. M8 will store what you type into apps, so these came first.

- **An agent has to say how much it wants.** A plan that left this out got everything a source returns. Now it is refused, with the choices and what each one shows. If there is only one, nobody has to name it.
- **A source has to answer in the form you approved.** If a number was promised and a text comes, the app doesn't get the answer. It learns that the call did run, so it won't repeat an action, and the inbox says what didn't fit. Values are never shown there.
- **A source that changes while an app is being built** is noticed. You would have been asked to allow the new meaning, with code that was made for the old one. Now the agent has to send the app again.
- **What a program says last arrives.** One that ended right after sending could lose its last values, messages and errors.
- **Five ways to take wyco down are gone.** All of it could stop if it was just answering a program that ended, if Deno was missing, or if a source sent an empty message (`null`) or an odd error. And it didn't start if a source described one of its tools in the wrong form. Now only that source is missing, and the page of sources says why. Texts with one of two rare line breaks (U+2028 and U+2029) never arrived at all.
- **Apps hear when wyco is away.** They used to be told "This app was updated". Live values now go on by themselves once wyco is back. An action that was cut off is never repeated, and the app hears that nobody knows whether it was done.
- **The approval screen names every field an app gets.** If a part of an answer could be empty, such as an optional owner, it was listed as held back although the app got some of its fields.

**What you may notice:**

- Programs you already have keep the old ending until an agent submits them again.
- An agent's plan may be refused once before it names a level. Apps you already allowed keep theirs.
- Agents see fewer tools of their own: only those with a single level. They reach the others through `wyco.invoke`, where they have to choose.
- If you write sources with `@wyco/sdk`, build them again. Otherwise two kinds of output are held back: an optional one without a value, and one that `.transform()` turns into another kind of value.
- Where a source answers with nothing (`null`), an app now gets `null`, and its types say so. It used to get an empty object. An app that counted on that may need its agent to submit it again.
- If the inbox says that an answer doesn't fit although the source is right, ask the agent to submit the app again. Apps allowed under an earlier part of M7.5 can have an incomplete record of what a source returns. You won't be asked again.

**Still open:** wyco compares kinds of values, such as text or number. It doesn't notice a new field, a number that is too large, or a text in the wrong format. The faults found along the way are listed in [current-state.md](docs/current-state.md#smaller-ones).

## Apps can't take the keyboard (2026-12-28)

An app could take over the keyboard and catch what you typed into another app, or into wyco itself. M8 will let apps store what you type, so this had to come first.

- **The keyboard stays where you put it.** Only a click or the Tab key moves it into an app. If an app takes it anyway, wyco gives it back to the field you were in.
- **This covers wyco's own fields and dialogs,** such as the one where you type a name to allow a dangerous action. It also covers the panel for reviews, which did not stop such an app by itself.
- **An app can't put the cursor in its own field while you are elsewhere,** for example when it opens. Click into it first.

**Still open:** in Firefox, an app that keeps trying can still catch a key now and then that you type into another app. In Chrome none got through. Details are in [F6](docs/current-state.md#f6-a-view-could-catch-what-you-type-elsewhere-fixed).

## Reviews open in a panel (2026-12-28)

A review used to push your apps down to make room. It now opens over the whole shell, and your tiles stay where they are.

- **It is clearly wyco's.** The panel dims everything, the app list too. An app can only draw in its own tile, so it can't imitate that.
- **It waits for your click.** Agents and apps can only add a row to the inbox. Closing the panel answers nothing, and the request stays in the inbox.
- **You allow what you read.** If the agent sends another version while you read, you can no longer allow the old one, and the new one appears when you ask for it. A double click can't allow anything by accident.
- **Words that aren't wyco's are in quotation marks:** the app's name and purpose, and how a source describes its tools. Before, they looked as if wyco had written them.
- **"Review" in the app list is a button of its own.** A click on the name opens the app, also while an update waits.

## M7.5, ninth part: an app pauses when a source changes (2026-12-28)

You approve an app because of what its sources say: this tool only reads, that one returns nothing private. A source can change its mind. Until now wyco only printed that to its log.

- **The app pauses.** That happens when something it uses becomes private, comes from others, can change or delete more than before, works in another way, or is gone. Its program stops and its view closes before another call gets through. Other apps go on.
- **You see it at once.** The tile gets a red title bar and says what changed. If wyco can offer the app as it is, "Review" shows the same code with only the difference marked. If not, it says that your agent has to update it.
- **Harmless changes don't stop anything:** other words, a milder effect, other fields, or a source that is only switched off.
- **Undoing the change is enough.** When the source says the same as before, the app goes on without asking you.
- **Nothing goes on under the old rules.** With a paused or replaced view go its open questions, its streams, and what you had allowed but it hadn't done yet. An update that waited while a source changed is built again, and an answer to the old one no longer counts.
- **Agents are told** that the app is paused and why, so they can send a version that fits.

**What you may notice:** nothing, unless one of your sources changes. wyco compares when it starts, and when a source that stopped starts again. A source that changes its tools while it runs isn't noticed until then. What you had typed into a view is lost when its app pauses.

## M7.5, eighth part: each decision says where access came from (2026-12-28)

The access panel says "You allowed this in update 2, on Dec 28". wyco worked that out each time, by comparing every older version of the app with the one before it. If one of those was damaged, it could no longer tell.

- **It is saved when an update goes live.** For the view and the program separately, wyco keeps which update gave them each kind of access. An update that only changes the code passes the list on.
- **Older versions are no longer needed for it.** One can be damaged or gone, and wyco still knows what you allowed and when.
- **It names what still counts.** If a program got access later and was then removed, the panel now names the update in which you allowed it for the view. It used to name the later one.
- **It doesn't guess.** Where the origin is already lost, the panel leaves it out until you allow that access again.

**What you may notice:** nothing, for your current apps. Their next update saves the list.

## M7.5, seventh part: apps go by what you approved (2026-12-28)

The last part saved what each approval means. Now everything goes by that record: the types an agent writes against, the check of a view, the approval screen, and every call.

- **A source can't loosen what you approved.** If it puts more fields into "names only", your apps still get the names. If it stops calling your mail private, a search still asks you first. What it becomes stricter about counts at once.
- **An update can't loosen it either.** New code takes over what the source says now. If that means something else than you approved, the update waits for you and says what changed, even if the agent only changed the colours. The same goes for a control that takes other input than before.
- **Your own settings always count.** What you write in `wyco.yaml` applies to every app at the next start, stricter or looser, and asks nothing.
- **No record, no run.** An app whose record is lost or damaged stops. If its sources still say the same, wyco can prove what the record was and brings it back. If not, it builds the app again from its own code and asks you, once.
- **Access is described while a source is off.** The title bar and the access panel used to lose track of it.
- **Two faults fixed on the way.** Agents now see your input limits in the types they code against, and not only in the plan. Sending code for a capability that is no longer connected now gives the reason instead of "Internal error".

**What you may notice:** apps that you approved before 2026-12-27 have no such record, so each asks you once more. wyco doesn't yet pause an app when a source gets stricter. That comes with the ninth part.

## Text over other text is found (2026-12-27)

An agent built a set of gauges on which the reading ran into the numbers of the scale. wyco's check passed it, and an agent can't see its own view.

- **The check now reports text drawn over other text,** with both texts and the tile widths where it happens. It leaves out what is meant to be there, such as an open menu, a shadow of the same text, or a faint word in the background.
- **It found more than the gauges.** Of 69 views that models wrote for our tests, and that had passed, 13 have it. The usual case is a chart whose axis title is printed on its legend.
- **It can only see made-up values.** A longer real value may still collide.

## Agents know what is connected (2026-12-27)

Asked for a live market terminal, an agent started on a website, although wyco already had market data. Nothing had told it so: the names of your sources only came with the catalogue, which an agent reads once it has decided to use wyco.

- **The first thing an agent reads now names your connected sources,** and says that apps use them without needing keys from you.
- **It worked in the first try.** A market terminal and a command center, asked for without a word about wyco, both became apps.
- **Names only.** You choose them in `wyco.yaml`. Descriptions are written by the servers, and stay out of the text that tells an agent what to do.

**What you may notice:** the names of your sources now go to every agent that connects to wyco, also in conversations that have nothing to do with them.

## Views are checked at the size they are shown (2026-12-27)

wyco opened each new view in a frame 640px wide to check it. A tile is usually a little narrower, and 640px is exactly where many layouts change from one column to several. So the check saw columns, and you saw a stack.

- **The check uses the real sizes:** a tile on a full HD screen, one on a laptop, and one as narrow as a phone. It says at which of them a view scrolls sideways.
- **It finds columns that never appear,** because they wait for a window wider than a tile. The first two apps an agent built have four of these, and all four are now reported.
- **One set of numbers.** The shell, the check and the text for agents use the same ones, and a test compares them with the shell's stylesheet.

**What you may notice:** agents may send a new view once more before you see it, because they have more to fix.

## Agents are told what they are building (2026-12-27)

The first agent to use wyco without any help built two working apps, but had to find out by itself what an app is made of and where it appears. Both apps stacked everything in one column, because they waited for a width that a tile seldom has.

- **Agents hear about the components and the workspace when they connect:** what a view and a background program are each for, when to use which, and that a view is a tile beside other apps.
- **The rules for writing code come with the accepted plan,** as a `guide` for each component the app has. `wyco.get_app` sends it too. The description of `wyco.submit_source` had grown past the 2,048 characters after which some clients cut it off.
- **New rules for views** cover the width and height of a tile, columns that fit it, and what the title bar already shows. Background programs have a guide of their own for the first time.
- **The manifest rules now say what `input_constraints` looks like.** One of the two apps had a limit in the wrong form, which wyco accepted and which did nothing.

**What you may notice:** agents need to reconnect to wyco to get the new text. Existing apps stay as they are.

## M7.5, sixth part: what an approval means is saved (2026-12-27)

You approve "read the shares, names only". What that means was never written down: wyco looked it up at each call, in whatever the source said that day. Now each update is saved with an **environment** for each of its parts: the fields it gets, the labels and effects of what it uses, the limits, and which calls ask you and why.

- **Nothing runs differently yet.** The records are saved next to the checks wyco already had, and tests confirm that both give the same answers. The next part switches over to them.
- **wyco tells you at the start** when something an app uses is no longer as you approved it, in the window where you started it. It doesn't act on that yet. Rewording a description doesn't count, and neither does a source that is offline.
- **The approval screen marks calls that will ask you something else.** If an update adds a news feed to an app that controls a fan, the fan now shows "Asks you every time. Before: runs without asking." It used to stand under "Access that stays the same".
- **Apps with the same access share a record,** but never an approval.

**What you may notice:** a new folder, `~/.wyco/environments`. Apps you already have get their first record with their next update.

## M7.5, fifth part: one list of access (2026-12-27)

A manifest named each capability twice: once for the app, and again in every component that uses it. Now each capability says who uses it, for example `"used_by": ["view"]`. Environments, the next step, are worked out from this list.

- **Your apps go on as they are.** Apps in the old form are converted when they are read, without asking you and without touching their files.
- **An app can't ask for something that nothing in it uses.** An older app that did keeps asking you as before, until an agent next changes its manifest.
- **You see better what changes.** If an update lets the background program use something that only the view could, the approval screen now marks it. Before, it stood under "Access that stays the same".
- **Taking something away from the program no longer restarts the view.** Both have their own access, and only the one that changed is affected.
- **Agents write less.** `entry` and `runtime` may be left out. An agent that still writes `allowed_capabilities` is told what to write instead.
- **Fixed:** when a source ended right after starting, wyco sometimes said only "exited (code 1)". Now it waits up to half a second for the last line the source wrote, which often says why.

**What you may notice:** a manifest you keep in a file needs the new form before an agent can submit it again.

## Towards 1.0: what others wrote can't act for you (2026-12-27)

The label `untrusted` marks text that others wrote. It was meant to keep such text from steering what an app does, but on its own it did nothing: an app that read a public channel could post to it, or switch something at home, without asking.

- **An app that can read untrusted data asks before every change.** One that can read private data asks before every call that leaves the computer, as before. The two rules no longer depend on each other.
- **It goes by what the app can read,** in any of its parts, not by what it has read. wyco can't follow a value inside an app, and this way the approval screen tells you in advance which calls will ask.
- **A background program can't make such a call,** because nobody is there to answer. The approval screen says so, agents are told, and the history now shows the refused call.
- **Searching private data keeps asking.** An exception was considered and dropped, because wyco can't check where a tool sends what it is given.

**What you may notice:** apps that combine a news feed or a chat with something they can change now ask each time, and programs that did this on their own stop working. Two separate apps don't have this problem. If a server doesn't say which of its tools only read, mark them with `effect: none` in `wyco.yaml`.

## Towards 1.0: ordinary MCP servers (2026-12-26)

People will first use wyco with MCP servers they already have, and those say little about themselves. Connecting a stand-in for one showed these faults.

- **Private data can't leave unasked.** An app approved once could read your mail and send it on. Now a source that doesn't label its own tools counts as private until you say otherwise with `private: true` or `private: false` in `wyco.yaml`. The shell lists the sources you haven't answered for.
- **`defaults.labels` adds labels.** It used to replace wyco's guess, so marking a mail server as `sensitive` made its sending tool look harmless.
- **All tools and whole answers arrive.** wyco read only the first page of a server's tools, and only the first part of an answer.
- **A stopped server starts again** at the next call. wyco never repeats the call that was lost, and refuses a tool that changed in between. Before, the server stayed gone until wyco was restarted, and the shell showed it as fine.
- **Servers can check on wyco.** A `ping` got no answer, and could make a running call fail.
- **Newer schemas work.** Every call failed to a tool that names a 2019-09 or 2020-12 version of JSON Schema.

**What you may notice:** apps that use a third-party server ask before every call that leaves the computer, searches included, until you set `private: false` for it. If you used `defaults.labels` to drop `external`, set `labels` for each tool in `overrides` instead.

A trial also showed that an agent can describe a tool's answers well enough to build on, if a missing field is never an error. The results are in [docs/design.md](docs/design.md#1-using-the-servers-people-already-have).

## M7.5, fourth part: who decided (2026-12-26)

The history could only name an agent or an app, so an app you approved seemed to have approved itself. Saved Environments will point to the decision behind each approval, so that decision has to name the right person.

- **The history says "You" where you decided,** and "wyco" where an update went live without asking you. Below it stands who had asked, and which app it is about.
- **Only your browser's sign-in counts as you.** What an agent calls itself is shown as a name, and proves nothing.
- **Each update remembers who sent it,** also after a restart.
- **Fixed:** if an agent gave a name wyco couldn't use, its update went live, but the agent got an error and the history said nothing.

Older entries are not rewritten, so approvals from before this still name the app.

## M7.5, third part: two gaps in asking (2026-12-26)

Both let an agent's update do more than you had allowed, without asking. They were found while checking the plan for Environments, which has to be able to rely on these rules.

- **An open view can't outlive its rules.** wyco asks before an app that reads private data sends anything out. If an update dropped the private data, the asking stopped, but a view that was already open could still hold the old values. Now such a view stops working and is loaded again, and what the old program sent is dropped at once, even if it wasn't running.
- **`exists` can say more than `count`.** The earlier fix for wider tiers missed this. A yes or no value counts as 1 either way, so an app allowed only the `count` of a door lock could go to `exists` unasked, and see whether it was locked. Now wyco asks unless the new tier can't tell apart anything the old one didn't.

**What you may notice:** an open view reloads, or offers to, when an update changes how often the app has to ask you. After an update to an app's program, a view shows nothing from it until the new program has sent something.

## M7.5, second part: a tidier daemon (2026-12-26)

Nothing works differently. The next steps change how approvals and saved data work, and are easier to review once each file has one job.

- **The daemon's files are in six folders,** and its tests are sorted the same way: `http`, `gate`, `apps`, `sources`, `build` and `preview`.
- **`index.ts` only starts the daemon.** It also held every route, the building of submitted code and a list of exports. Other packages now import from `exports.ts`, which names what they may use.
- **Unused code is gone:** the counter on every signal, several types and helpers, the empty `packages/shared`, and `POST /apps/:id/props`, which only tests called. Props are sent when opening or submitting an app, as before.
- **Fixed:** `pnpm dev` could not start the daemon.

`gate.ts` still does too much, and is next.

## M7.5, first part: four broken promises (2026-12-26)

The user's settings and approvals now mean what they say. M8 will store private data according to them, so this had to come first.

- **An app can't loosen the user's input limits.** If `wyco.yaml` said `pattern: ^/media/` and an app asked for `pattern: .*`, the app's won. Now both apply.
- **`defaults` in `wyco.yaml` work for every source.** `defaults.labels` was ignored for tools of other MCP servers, and `defaults.effect: none` could hide a destructive tool. Defaults now replace wyco's guess, and never lower what a source says about itself.
- **A tier that shows more always asks.** Before, it depended on the order in which the tiers were written. An update could go from `count` to `full` unasked if `full` was written first.
- **Two apps can't share a folder.** Planning `home/nas` could make an approved `home_nas` disappear after a restart. New IDs may only use letters, digits, `.`, `_` and `-`, and existing apps keep theirs.

**What you may notice:** if your `wyco.yaml` has `defaults`, tools can get more labels than before, and wyco may ask more often. An agent that names no tier now gets the first one in the source's own order, or a narrower one you added. (Since the tenth part it has to name one.)

## Handler shapes (2026-12-26)

A source is now written with `request`, `stream` or `fire`, and TypeScript checks that the handler fits. Before, one function took any handler for any shape. This comes before M8, which will add sources of its own.

- **`fire` needs no output,** and none of them needs an `input` if there is nothing to pass. `fire` must state its effect, because an action without one would be treated as harmless.
- **The daemon runs every shape the same way,** as an observable of signals. Reads, streams and agents' calls each had their own copy of that code.
- **An action runs once and to its end,** even if the view closes meanwhile. Views get a promise for any action. Before, one that returned a result through `request` gave an observable, and subscribing twice would have repeated it.
- **Fixed:** a request's handler was never told to stop. Its `signal` now aborts when the view gives up or is replaced, and other MCP servers are sent the standard cancellation.
- **Fixed:** a failed one-off call from a background program could stop the whole daemon. The program now gets an error, without the source's own text, which may quote private values. The daemon's log has it.

**To update a source:** replace `capability(name, { shape, … })` with the function named after the shape, and swap the handler's parameters to `(ctx, arg)`. An action that returns something is a `request` with an `effect`. Then [rebuild it](README.md#after-changing-a-package) and restart wyco: a source built against the older SDK does not start. **To update a view:** installed apps keep working, but the next change to a view must await actions that it used to subscribe to. That includes tools of third-party servers that don't say they only read.

## M7, third part: the trace (2026-12-26)

The shell can now answer "which change gave this app access to that?" This completes the required part of M7.

- **Every kind of access says where it came from.** An app's access panel shows, for example, "You allowed this in update 2, on Dec 26". An update that only changes code does not take the credit.
- **History names the update** behind each decision, call and start of a view or program, and the update that gave it the access it used.
- **History survives a restart.** It used to start empty each time, although everything was in the file.
- **More is recorded:** refused streams, input outside the allowed limits, views and programs starting, and an update that was allowed but could not be used.
- **Fixed:** a call that failed partway left no record, although it may have had effects. Calls are now recorded before they run, including agents' own.

M8 will add who last wrote a saved document to the same records.

## M7, second part: following updates (2026-12-25)

Each application now has a slot: a stream that gives the version in use, then every change to it. Programs and open views follow the slot, where before each route had to remember to tell them. The same shape will carry saved documents (M8) and applications with several tiles (M8.5).

- **Open views update by themselves.** If the user is in a view, or has entered something in it, the shell offers to reload it and leaves it alone until then.
- **The shell hears about changes at once** when an update is applied, waits or is declined, and when a program starts or stops. Before, that could take 5 seconds.
- **A program restarts only for its own changes.** New access for the view alone no longer restarts it. Several quick updates cause one restart, and a program stopped during an update stays stopped.
- **Fixed:** when an old program was slow to stop, wyco could lose track of the one that replaced it.

### Sessions

wyco checked what a call may do, but not which version was making it. Now each open view and running program has a session, and an update that changes it ends that session.

- **A replaced view or program can do nothing more.** Its calls are refused, its streams stop, and what it was asking the user is withdrawn, even if the user had allowed it and it had not happened yet.
- **Callers no longer say who they are.** A call names its session, and the daemon looks up the app, the component and the version.
- **A view may only follow its program if its manifest says so.** This was checked when the view was built, but not when it ran.
- **A confirmation counts for the copy of the view that asked,** not for another one that is open.
- **Calls are recorded with the version that made them,** which the trace will build on.

A view that is still in use gets a new session after the daemon restarts. M8 will check every read and write of saved data against the same sessions.

## M7, first part: safe updates (2026-12-25)

**Before:** submitting code for an update replaced the running view at once, even if the update asked for more access and nobody had approved it. In the other direction, an update that asked for less access never took effect: the old, wider access stayed in force.

**Now:** each application has three separate parts: the agent's draft, the update waiting for the user, and the version in use. Only the version in use ever runs.

### Added

- **Revisions.** Every finished update is saved whole and never changed afterwards: manifest, source and built code, with a digest that is checked before it runs. An interrupted write leaves the previous version in use.
- **Decline.** The user can turn down an update. The app stays as it was, and the agent's draft goes back to the version in use, so its next small fix does not ask for the declined access again. A newer draft is kept.
- **App updates** on the History page. The latest 10 updates of each app: what changed, who allowed it, and whether it ever ran.
- **Refusal of broken views.** An update is refused if its view shows nothing, stops responding or tries to leave its page. Other findings are still only advice, because made-up data can cause them. If the check cannot be made, the update goes ahead and is marked as not tested.

### Changed

- **An update that needs no more access applies at once,** manifest included, and is recorded. One that needs more waits for the user.
- **More changes ask first:** dropping a confirmation, and giving a view another stream.
- **Removing a program no longer asks,** because it only reduces access.
- **A running program restarts** only when an update changes its code or access.
- **Agents get clearer answers.** `wyco.submit_source` returns `update`: `active`, `awaiting_approval` or `unfinished`. Opening an app that is not approved says whether it is waiting, unfinished or declined. `wyco.list_apps` shows `last_update_declined`.

### Upgrading

- Saved apps are converted when the daemon next starts. Approved apps keep their access and props, and do not ask again.
- The old files stay in place. If you go back to an earlier version of wyco and change an app there, the change does not carry over to this one.
- An app is not loaded if its version in use, or an update waiting for the user, was altered on disk. The reason is in the daemon's log.

### Known limits

- An app cannot be removed yet, so a new app that was declined stays in the sidebar.
- After the daemon restarts, live values such as processor load stay at their last value in views that were open, until the view is opened again. Everything else in the view keeps working.

### Follow-ups to M7

1. Restore an earlier revision, asking only if it needs more access than the one in use.
2. Compare the source of two revisions, and later show before and after previews with the same made-up data.
