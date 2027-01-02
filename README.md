# wyco

> _"with your consent, obviously"_ — a local-first consent boundary and persistent software layer for AI agents.

See [docs/concepts.md](docs/concepts.md) for a quick conceptual guide mapping wyco's terms onto established security and systems models (DIFC, ocaps, microkernels, trusted path), [docs/design.md](docs/design.md) for the locked v1 architecture specification, and [docs/remodel.md](docs/remodel.md) for where it is going: apps made of units that can use each other.

## Quick Setup

Requires **Node.js ≥ 22.6**, **pnpm 12.30.1**, and **Deno** (see [Prerequisites](#prerequisites)).

### Option 1: Try it locally (one machine)

Run the demo daemon and open the Trusted Shell:

```sh
pnpm install
pnpm demo
```

Open the printed pairing link (or run `pnpm shell:open` for an isolated shell window), then connect your MCP harness to `apps/mcp-server/dist/index.js`:

```sh
# Claude Code
claude mcp add --scope user wyco -- node "$PWD/apps/mcp-server/dist/index.js"
```

```json
// Claude Desktop, Cursor, or other MCP clients
{
  "mcpServers": {
    "wyco": {
      "command": "node",
      "args": ["/path/to/wyco/apps/mcp-server/dist/index.js"]
    }
  }
}
```

On one machine, Deno programs are fully sandboxed, and so are views if you open the shell with `pnpm shell:open`. You can test the whole workflow immediately, but a shell-capable agent running as your OS user could still read `~/.wyco` or reach local devices directly.

### Option 2: Real privacy boundary (two machines or a VM)

To keep the agent from bypassing wyco, run wyco and the Trusted Shell on a machine the agent cannot log in to, and forward only wyco's loopback port to the agent's machine:

```sh
# On the wyco machine (after starting wyco)
ssh -N -R 127.0.0.1:3000:127.0.0.1:3000 <agent-host>
```

On the agent's machine, give the MCP server **only** the contents of `~/.wyco/agent-token` (never `shell-token` or a pairing link) and disable local autostart:

```json
{
  "mcpServers": {
    "wyco": {
      "command": "node",
      "args": ["/path/to/wyco/apps/mcp-server/dist/index.js"],
      "env": {
        "WYCO_AGENT_TOKEN": "<contents of ~/.wyco/agent-token>",
        "WYCO_NO_AUTOSTART": "1",
        "WYCO_DAEMON_URL": "http://127.0.0.1:3000"
      }
    }
  }
}
```

See [Recommended Setup: Two Machines](#recommended-setup-two-machines) for the full threat-model checklist and [Opening the Shell in Its Own Window](#opening-the-shell-in-its-own-window) for isolating views from browser egress.

## Workspace Layout

```
wyco/
├── Taskfile.yml          # Task runner entry points
├── pnpm-workspace.yaml   # Workspace globs: apps/*, packages/*
├── tsconfig.base.json    # Shared strict ESM TypeScript config
├── docs/
│   ├── concepts.md       # How wyco's ontology maps to DIFC, ocaps, microkernels and trusted path
│   ├── current-state.md  # What the code does today, and where it pulls against itself
│   ├── design.md         # Locked v1 architecture specification
│   └── remodel.md        # Units, environments and runs: what is being built now, with measurements
├── apps/
│   ├── daemon/           # @wyco/daemon — Decides, stores, builds and runs. In src/:
│   │   ├── http/         #   Who is calling, the routes, the shell's page
│   │   ├── gate/         #   What may be reached: approvals, labels, tiers, limits, the log
│   │   ├── units/        #   Installed units: revisions, sessions, submissions, programs
│   │   ├── sources/      #   wyco.yaml, MCP servers and their keys
│   │   ├── build/        #   Types for agents, and compiling what they write
│   │   └── preview/      #   Opening a view with made-up data to see whether it works
│   ├── mcp-server/       # @wyco/mcp-server — MCP front-end for external agent harnesses (M5)
│   └── web-ui/           # @wyco/web-ui — Trusted Shell + sandboxed iframe host (M5)
├── examples/
│   ├── apps/             # Apps to try, each with its manifest and its code
│   └── servers/          # Their sources: this computer, the weather, a Roku TV, and music
└── packages/
    ├── core/             # @wyco/core — Canonical Zod contracts, Signal<T>, manifests, wire frames
    ├── evals/            # @wyco/evals — Local/remote LLM authoring benchmark suite
    └── sdk/              # @wyco/sdk — Writing sources with request, stream, action and control
```

All packages are ESM (`"type": "module"`), compiled with `tsc` to `dist/`, and currently `private: true`.

## Prerequisites

- **Node.js ≥ 22.6** (native TypeScript type-stripping and built-in `node --test`)
- **pnpm 12.30.1** (pinned via `packageManager` in root `package.json`)
- **Deno** (runs background programs, without any permission)
- **Chrome or Chromium** (optional — lets agents see whether a view they wrote works. Set `WYCO_BROWSER` if it is not on your `PATH`)
- **[Task](https://taskfile.dev)** (optional — root `package.json` scripts mirror every task with plain `pnpm`)

## Commands

```sh
pnpm install       # Install workspace dependencies (or: task install)
pnpm build         # Build all packages and apps in topological order (or: task build)
pnpm typecheck     # Type-check all packages and apps (or: task typecheck)
pnpm lint          # Check that every `if` has braces and private methods come last (or: task lint)
pnpm test          # Run that check, then unit tests across the workspace (or: task test)
pnpm eval          # Run wyco authoring evals against local/remote LLM (or: task eval)
pnpm dev           # Run dev watchers in parallel (or: task dev)
pnpm clean         # Remove dist/ output everywhere (or: task clean)
```

### After Changing a Package

Everything runs from `dist/`, so a change has no effect until it is built, and until the daemon is restarted if the daemon or a source uses it. `pnpm build` rebuilds all of it. To rebuild one package and everything that depends on it:

```sh
pnpm --filter "...@wyco/sdk" build
```

Three things that look like other problems:

- **`pnpm build` stops at the first package that fails,** and so do `pnpm test` and `pnpm demo`, which start with it. Packages after it keep their old `dist/`. Fix the first error in the output and run it again.
- **A source that says `does not provide an export named …`** was built against an older `@wyco/sdk`. Rebuild it as above. If it then fails to compile, its code needs the change that the [change log](CHANGELOG.md) describes.
- **Daemon tests that show old behaviour** import `apps/daemon/dist`. Build before running them one at a time. `pnpm test` does it for you.

### Running Evaluations

`@wyco/evals` targets any OpenAI-compatible endpoint (defaulting to `http://127.0.0.1:8080/v1` and auto-detecting the loaded model from `GET /v1/models`):

```sh
pnpm eval
WYCO_EVAL_BASE_URL=http://127.0.0.1:8080/v1 WYCO_EVAL_TASKS=plan-nas-dashboard,program-nas-alerts pnpm eval
```

Results go to `packages/evals/results/` (gitignored), or to the folder in `WYCO_EVAL_RESULTS`. Each one is saved at once, for this and all evaluations below:

- **If one is cut off, run the same command again.** It goes on where it stopped, unless the settings, the model or the built code changed since. Then it starts over, so that results of two versions never mix.
- **If the model goes away,** the evaluation waits for it and repeats the request that was cut off.

To run one without a terminal or an agent session, start it as a service (needs systemd):

```sh
WYCO_EVAL_RUNS=5 pnpm --filter @wyco/evals eval:background privacy
```

The others are `authoring` (which is `pnpm eval`), `views`, `manifests`, `manifest-checks`, `edits` and `light`. Progress is in `results/privacy.log`. Logging out or restarting the computer still ends it, and then the same command goes on.

To compare views written with and without Recharts and Tailwind, using wyco's own compiler and render check:

```sh
WYCO_EVAL_RUNS=4 pnpm --filter @wyco/evals eval:views
```

To measure how well agents write manifests as apps grow, and how often they ask for too much access:

```sh
WYCO_EVAL_RUNS=5 pnpm --filter @wyco/evals eval:manifests
```

`WYCO_EVAL_RULE="…"` adds a rule to what the model is told. `eval:manifest-checks`, with the file that this saved, measures whether a second look removes access that nobody asked for.

To compare ways of sending a change to code: all of it again, blocks with the old and the new lines, or a list of replacements:

```sh
WYCO_EVAL_RUNS=4 pnpm --filter @wyco/evals eval:edits
```

To see whether private data stays out of a model's sight while the user still gets what they ask for, with made-up mail, bank and calendar data (needs Chrome):

```sh
WYCO_EVAL_RUNS=5 pnpm --filter @wyco/evals eval:privacy
```

`WYCO_EVAL_READS=allowed` keeps nothing from the model, to see what it would read. Compare with [the last measurement](docs/remodel.md#the-privacy-tasks-after-step-2).

To see whether apps that change a light begin and end when they should, and get along with another app that wants it too, with a made-up light (needs Chrome and Deno):

```sh
WYCO_EVAL_RUNS=5 pnpm --filter @wyco/evals eval:light
```

A scripted user opens what the model made, presses its buttons, lets another app take the light and give it back, and switches modes off. They also turn off a part of an app, and decline one for a part that they don't want. The [eight requests](packages/evals/src/light/tasks.ts) say what has to be true after each step.

## Running the Demo

```sh
pnpm demo
```

This builds everything and starts the daemon with the sources in `examples/servers/wyco.yaml`. Open the **pairing link** it prints to sign your browser in to the Trusted Shell. Each link works once, for 5 minutes. If you need another, or an agent started the daemon in the background:

```sh
pnpm shell:pair
```

Then try an example. They are at the top left, and their code is in [`examples/apps`](examples/apps):

- **Computer** shows how busy this computer is. A background unit tells you when the memory is nearly full, also while the app is closed if you switch it on.
- **Music player** plays the songs in `examples/servers/music`. Set `MUSIC_DIR` in `examples/servers/wyco.yaml` to play your own.
- **TV remote** controls a Roku TV, and shows what is on. Save its address first, with `pnpm secret ROKU_IP`. What is on counts as private, so your agent doesn't see it unless you say so.
- **Weather** shows the next hours in a few cities.

## Opening the Shell in Its Own Window

For private data, open the shell with this instead of the link:

```sh
pnpm shell:open
```

It opens a window of Chrome or Chromium that reaches wyco and nothing else, and signs it in. In an ordinary browser window, the code of a view can send data to the internet without asking you. The page can't prevent that, because its rules don't cover WebRTC (made for calls) or connections that a browser opens in advance. Only the browser itself can.

If you look at wyco from another computer, `pnpm shell:open --print` shows the command to run there, for Linux, macOS and Windows. It expects a tunnel to wyco.

- The window has a browser profile of its own, in `~/.wyco/shell-window`, or `.wyco-shell-window` in your home folder on another computer. So your other Chrome windows stay as they are.
- Links to other sites don't open in it.
- An ordinary window still works, without this protection. It says so at the bottom left: "Apps can get around wyco in this window".

## Connecting an Agent

Any agent that can use MCP servers can build apps, with wyco's own MCP server, `apps/mcp-server/dist/index.js`. For Claude Code, after `pnpm build` in this folder:

```sh
claude mcp add --scope user wyco -- node "$PWD/apps/mcp-server/dist/index.js"
```

Other harnesses take the same as a configuration, with the full path:

```json
{ "mcpServers": { "wyco": { "command": "node", "args": ["/path/to/wyco/apps/mcp-server/dist/index.js"] } } }
```

Start a new session after that, and ask for something, such as "Build me an app that shows the load of this computer". wyco asks you in the shell before the app runs. If no daemon is running, the MCP server starts one in the background, and `pnpm shell:pair` prints a link to its shell.

The agent runs as you here, so it could read wyco's keys. See [Two Machines](#recommended-setup-two-machines) for a setup where it can't.

## Adding a Source

Every source is an MCP server listed in `wyco.yaml`. `@wyco/sdk` adds labels, disclosure tiers, and when an action asks you:

```ts
import { createServer, request } from '@wyco/sdk'
import { z } from 'zod'

const mail = createServer('mail', { description: 'My mail' })

mail.register(
  request('inbox', {
    description: 'Messages in the inbox, newest first',
    labels: ['sensitive', 'untrusted'], // private, and written by others
    output: z.array(z.object({ from: z.string(), subject: z.string(), body: z.string() })),
    tiers: { count: { reduce: 'count' }, headers: { fields: ['from', 'subject'] }, full: '*' },
    handler: async () => readInbox(),
  })
)

await mail.serve()
```

What a handler may return follows from the function you use:

| Function | Handler | For |
| --- | --- | --- |
| `request` | `async (ctx, arg) => value` | One answer |
| `stream` | `async function* (ctx, arg) { yield value }` | Values over time |
| `action` | `async (ctx, arg) => {}` | Doing something. With an `output`, it also returns a value |

`arg` has the type of `input`, which you can leave out. Pass `ctx.signal` to anything slow, so that it stops when nobody waits for it any more.

If it matters that a call happened, and not only what it returned, it is an `action`. Its `asksWhen` says when wyco asks you before it:

| `asksWhen` | wyco asks | For |
| --- | --- | --- |
| `'never'` | Not by itself | What nobody would mind, such as the color of a light. Not for an action that is `external`. |
| `'tainted'`, or left out | If text from outside could be behind the call | Most actions |
| `'always'` | Each time, and you type its name | What can't be undone, such as deleting a share |

```ts
light.register(
  action('color', {
    description: 'Turn the light on in one color',
    input: z.object({ color: z.string() }),
    asksWhen: 'never',
    handler: async (ctx, { color }) => setColor(color),
  })
)
```

**For something that only one app should change at a time,** such as a light, also register `control`. It names the device, and says how to save and restore it:

```ts
light.register(
  control({
    device: 'the light',
    state: z.object({ on: z.boolean(), color: z.string() }),
    save: async () => readLight(),
    restore: async (ctx, saved) => setLight(saved),
  })
)
```

The first app that changes the light then has it, wyco asks you before another one gets it, and the light goes back to how it was once an app is done. Offer how it is set as a `stream` too, so that an app hears it when another one changes it. Sources that others made can't do this yet.

Labels are yours to get right: `sensitive` for private output, `external` if the input leaves this computer, and `untrusted` if others wrote the output. A source that checks what it gets and lets only numbers and times through, as the weather example does, doesn't need `untrusted`. A `request` without labels never asks, so don't use one for something that acts. For a narrower view that tiers can't express, register a second capability.

Third-party MCP servers work too, and default to `sensitive`, `untrusted` and `external`. Say in `wyco.yaml` whether each one returns private data (see [Who Can Do What](#who-can-do-what)). `examples/servers/` has four sources made with `@wyco/sdk`. For your own, write a `wyco.yaml` in a folder outside this one, and start wyco with `WYCO_CONFIG=/path/to/wyco.yaml pnpm --filter @wyco/daemon start`. The commands in it run in its folder.

### Keys

Never write a key in `wyco.yaml`. List its name under the source that needs it:

```yaml
search:
  command: ['node', 'search.js']
  secrets: [SEARCH_API_KEY]
```

Then supply the value in either of two ways, and restart wyco.

**Save it with wyco.** It asks for the value without showing it, and keeps it out of your shell history:

```sh
pnpm secret SEARCH_API_KEY
```

`pnpm secret` lists saved names, and `pnpm secret --remove NAME` deletes one. Run `pnpm build` first on a fresh checkout. Values are kept in `~/.wyco/secrets.json`, which only your OS user can read. The file is not encrypted.

**Or set it in the environment** that starts wyco, with an export, direnv or a password manager's run command. This wins over a saved value. Two things to know:

- Agents started from a shell that exports a key inherit it too, and could use it without going through wyco.
- When an agent starts wyco in the background, wyco only gets the variables that agent's app passes on, so an exported key may be missing.

Either way, a source receives only the keys it lists, plus basics: `PATH`, home and temporary folders, language and time zone, and proxy and certificate settings. The full list is `INHERITED_ENV` in [`mcp-client.ts`](apps/daemon/src/sources/mcp-client.ts). Put any other settings it needs under `env`. If a server works in your terminal but not in wyco, a variable missing here is a likely cause.

This keeps keys from being passed around, but it is not a sandbox: a source runs as your OS user and can read your files. A password inside `HTTP_PROXY` reaches every source.

## Units

An app is made of **units**. Each is one piece of code with a manifest that lists all it may use, and you approve each one once:

```json
{
  "units": {
    "hot-shares": {
      "purpose": "Shares that are nearly full",
      "runs": "background",
      "uses": { "nas.shares.list": { "tier": "metadata_only" } },
      "output": { "shape": "stream", "schema": { "type": "array", "items": { "type": "string" } } }
    },
    "nas-overview": {
      "purpose": "Show which shares need attention",
      "runs": "screen",
      "uses": {
        "hot-shares": { "tier": "full" },
        "nas.fan.setTargetTemp": { "tier": "full", "optional": true }
      }
    }
  }
}
```

- `runs: "screen"` is a React view. `runs: "background"` is an RxJS program, which runs while a view uses it, or for as long as you switch it on. One that changes something, such as a mode for the light, doesn't start just because a view shows it: you switch it on, or an app does that you allowed to start it.
- **Showing a program that changes something doesn't start it.** A view reads what such a program sends while it runs, and hears when it is off. To start it as well, the view needs `"start": true` next to the program in `uses`, and the approval tells you what that can change.
- **A background unit can take an input,** such as `quotes({ symbol })`. Then it runs once for each call, like a function, and stops when the caller has what it wanted. If wyco has to ask you about something it does, the question appears in the view that it runs for.
- **A unit uses another one like any capability.** `nas-overview` calls `hotShares()` from `@wyco/units`, and a second view can use the same program without your approving that again.
- **Messages to your inbox** need `core.notify` in a unit's list, like any other access.
- **One app at a time changes the light,** or anything else whose source says so. If another one wants to, wyco asks you, and you can lend it the light until it's done, for an hour, or always. What you press in a view goes first. The inbox lists the apps that use the light in their order, and lets you drop some or all of them. With the lock next to it, no app changes the light for 1 hour, 3 hours, or until you unlock it.
- **An agent can call a unit too,** if it gives an answer. If the unit can read private data, you see the answer first, and the agent doesn't even hear whether the call worked.
- **An agent can switch a background unit on and off,** with `wyco.switch_unit`. So you can ask for a mode, such as one that shows the load of your computer on the light while you play. An agent can start a mode without asking if it could do all that the mode does without asking, such as setting the light. Otherwise wyco asks you, and it always asks before an agent stops something. You can change both on the page [Agents](#what-agents-may-do-without-asking).
- **You can turn off what an app does without.** An agent marks that as `"optional": true`, and it gets a switch in the approval. So you can allow an app and keep it off the internet. The rest of the app goes on, and you can change your mind later in the app's access. An update that still does without it keeps it off.
- **If you decline an app, you can say what you didn't want.** The agent hears it and goes on without that.
- Units that need each other are approved with one click. What is covered by a line further up is folded away. If something a unit uses changes or is removed, the unit pauses.

Agents are told what a unit can be, and where it appears, when they connect. Once a plan is accepted, `wyco.plan_units` answers with a `guide` that has each rule once and says which units it is for, and `wyco.get_unit` sends the rules for an existing one. The rules for views are in [`packages/core/src/view.ts`](packages/core/src/view.ts), and everything else is in [`apps/mcp-server/src/guidance.ts`](apps/mcp-server/src/guidance.ts).

### Writing Views

- A view is **one tile in the workspace**, usually 396 to 636px wide. `sm:` and `md:` go by the tile's width, so most tiles never reach them. The class `grid` fits its columns to the space. These sizes come from [`packages/core/src/shell.ts`](packages/core/src/shell.ts), which the shell uses too.
- Plain HTML elements are already styled, in light and dark.
- **Recharts** draws charts: `import { LineChart } from "recharts"`. Only views that use it carry it.
- **Tailwind** classes work in `className`, but its colours are only wyco's own: `bg-surface`, `text-muted`, `border-line`, `text-good`. A class with no effect is reported as a warning.

An agent works on a draft, which you don't have yet. With `wyco.try_unit` it sends code and hears what comes of it, as often as it needs. wyco opens a view in a hidden browser with made-up data and tells the agent what it shows: visible text, how much is drawn, and any problems, such as errors, a blank view, a chart without data, ignored input, unreadable text, text over other text, or columns that never appear. It opens the view in a tile of usual size, and then makes it narrower. Sources are never called and your data is never read. A view that shows nothing, stops responding or leaves its page is refused. Everything else in the report is advice. Without a browser it says `not_checked`.

The agent also uses the view before you do. It names what to click on, and hears what each click called, with which input, and which text came or went. It can also ask for a picture. All of it runs on made-up data, so no light goes on.

wyco also opens a view without each optional part, and without all of them. If nothing is left to see, or it fails, the agent has to fix that first. So a switch in the approval never gives you a broken app.

To change a unit, an agent sends only the lines that change, as `edits`. wyco keeps all that it sends in the draft, also code that doesn't work, and the next edits go on from there.

Once the draft does what you asked for, the agent calls `wyco.submit_units` with the names of the units, and sends no code. So you get exactly what was tried. If nothing in it needs your approval, it is live at once. Otherwise it waits for you.

## Developing the Trusted Shell

Vite proxies to the daemon, which must be told to accept the dev origin:

```sh
WYCO_DEV_ORIGIN=http://localhost:5173 WYCO_CONFIG=examples/servers/wyco.yaml pnpm --filter @wyco/daemon start
```

```sh
pnpm --filter @wyco/web-ui dev
```

Then open `http://localhost:5173/` with the `#pair=…` part of the printed link.

## Who Can Do What

- **Trusted Shell** (your paired browser): approves apps, confirms calls, releases results, and reads runtime data.
- **Agents** (`~/.wyco/agent-token`, read automatically by the MCP server): read schemas, build apps and request calls. They are told the names of your connected sources as soon as they connect, so choose names in `wyco.yaml` that say what a source is for. Sensitive results, external calls and most actions wait for you.

For each unit, you can switch off what wyco asks about, such as changes that text from outside could be behind. The switches are in the approval and next to the unit's access. With the questions about private data or about actions that always ask off, new code for the unit waits for you instead.

### What agents may do without asking

The page **Agents** in the shell lists every action that an agent can take, by source, with starting and stopping your apps at the top. For each one, or for a whole source at once, you choose:

- **Go ahead:** agents do it without asking, for good.
- **Go ahead for 1 hour:** the same, and then wyco asks again. For what always asks or sends data out, this is the most that you can choose.
- **Ask me:** wyco asks each time.
- **Block:** agents can't do it.

Until you choose something, each action says itself whether it asks. While agents may do something for an hour that always asks or sends data out, the shell has a red frame, and the top of the inbox says what it is, with a button to end it.

Your choices count for every agent that is connected, and only for what agents do themselves. An app that acts on something it got from an agent asks as before. An agent never gets private data without you, and can't change these choices.

To keep agents from a tool that only reads, set `agent_access` in `wyco.yaml`:

```yaml
overrides:
  song:
    agent_access: deny
```

### Sources that others made

For a whole source, say whether it returns private data:

```yaml
servers:
  mail:
    command: ['npx', 'some-mail-server']
    private: true
```

An app that can read private data asks you before every call that leaves this computer, searches included. An app that can read what others wrote (`untrusted`) asks you before every change. A background program can't ask, so such a call fails there. Your inbox then says what was blocked, and leads to where you can let the app do it. What an app gets from another one counts as everything that the other can read.

Until you answer, a third-party source counts as private. `private: false` stops the first kind of question, so use it only for sources with nothing private in them. Changes still ask.

Many servers don't say which of their tools only read, and then every tool counts as an action. Say it for the ones you know:

```yaml
overrides:
  search_mail:
    shape: request # it only reads
    labels: ['sensitive', 'untrusted'] # without 'external', a search doesn't ask
  turn_on_lamp:
    asks_when: never # or tainted, or always
    labels: []
```

`defaults` next to `overrides` adds `labels` to all tools of a source, or sets their `shape` and `asks_when`. None of these can make a tool look safer than its source says it is. To remove a label that wyco guessed, such as `external` for a server that stays on this computer, set `labels` for that tool in `overrides`.

An agent with shell access running as your OS user may still be able to read wyco's files and credentials. The next section avoids that.

## Recommended Setup: Two Machines

wyco controls what apps can do. It can't control an agent that runs as your user on the same machine: that agent can read wyco's keys, and the token that approves apps. So keep them apart:

1. **Run wyco on a machine that the agent can't log in to.** Your keys, sources and approvals stay there. A virtual machine for the agent works too, if it shares no folders with the host. Don't put wyco in the virtual machine instead, because the host can read its disk.
2. **Open the tunnel from the wyco machine,** for example with `ssh -R`, and forward only wyco's port. wyco itself stays on `127.0.0.1`. The tunnel has to end on `127.0.0.1` too, because wyco refuses other host names.
3. **Give the agent's harness only the agent token.** wyco's MCP server runs on the agent's machine, with the content of `~/.wyco/agent-token` in `WYCO_AGENT_TOKEN`. Also set `WYCO_NO_AUTOSTART=1`, or it starts a second wyco there when the tunnel is down. If the tunnel ends on another port than 3000, set `WYCO_DAEMON_URL`. Never copy `~/.wyco/shell-token` or a pairing link to that machine.
4. **Open the Trusted Shell on a machine that the agent can't log in to,** such as the wyco machine, and [in its own window](#opening-the-shell-in-its-own-window). Whoever can use the browser that you paired can approve apps.
5. **Block the agent's machine from your private devices,** such as the NAS or the light. Otherwise the agent can go around wyco.

The tunnel is then the agent's only way in to your private data. It is not the only way out, because the agent still has the internet. So what you release to an agent can go anywhere.

On one machine, wyco still sandboxes the apps. Only the agent isn't sandboxed.

## Milestone Status

- **M0 (Workspace & Daemon Scaffold):** Done
- **M1 (Core Contracts & Wire Frames — `@wyco/core`):** Done (12 tests)
- **Evals (`@wyco/evals` baseline on `qwen4-35b-a3b-gsq-rco-iq3_xxs`):** Done (3 grader tests; 5 tasks wired)
- **M2 (Daemon Core — Projector, Validator, JSDoc Codegen, 2-bit DIFC, Rate Limiter, Audit, `wyco.yaml`):** Done
- **M3 (`@wyco/sdk` + Mock NAS Server + stdio MCP transport):** Done (2 SDK tests + live stdio integration test)
- **M4 (AppCompiler + `esbuild` + locked-down Deno Worker Supervisor):** Done (live Deno worker + fs-escape tests)
- **M5 (React Trusted Shell, Strict-CSP `MessageChannel` Iframe Host, `/view/json`, `@wyco/mcp-server`):** Done (14 daemon tests + MCP front-end test + Vite production build)
- **M6.5 (Shell/Agent Roles, Pairing, Daemon-Issued Confirmations, Release Requests):** Done
- **M6.6 (Shell Workspace, Inbox, Disclosure Views, Weather/Host/Brave Sources):** Done
- **M6.7 (View Toolkit — Recharts, Tailwind, Render Check):** Done
- **M7 (Application Revisions & Trace):** Done — safe updates, declining, the list of updates, sessions and the trace. Restoring and comparing versions are follow-ups. See the [change log](CHANGELOG.md)
- **M7.5 (Environments):** Done, with follow-ups
- **Remodel (units instead of apps, before M8):** In progress. See [remodel.md](docs/remodel.md#step-2-planned)
