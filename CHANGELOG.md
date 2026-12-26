# Change log

What changed in wyco, newest first, and why it matters for where the project is going. Entries follow the milestones in [docs/design.md](docs/design.md), which holds the full design. For milestones before M7, see [Milestone Status](README.md#milestone-status).

## Where this is heading

Agents build small applications for the user, and the user decides what those applications can reach. The next milestones let such an application be kept, trusted with private information, and used again:

| Milestone | What the user gains | Status |
| --- | --- | --- |
| **M7: Application Revisions & Trace** | Safe updates, with a record of what changed and who allowed it | Done, with follow-ups |
| **M7.5: Groundwork** | Approvals that still hold when a source changes, and a simpler manifest | Started |
| **M8: Private State** | Apps that remember what the user enters, without agents seeing it | Planned |
| **M8.5: Combined Applications** | Larger apps made of smaller ones that share information | Planned |
| **M9: Saved Copies** | One approved template used for many sets of data | Planned |
| **M10: Send to Agent** | A way to hand an app's data back to an agent, on purpose | Planned |

M7 comes first because the rest depend on it. An application can only be trusted with private data (M8) if an agent cannot quietly replace the code that reads it, and a template can only be reused (M9) if there is one known version to share.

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

**What you may notice:** if your `wyco.yaml` has `defaults`, tools can get more labels than before, and wyco may ask more often. An agent that names no tier now gets the first one in the source's own order, or a narrower one you added.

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
