# wyco

> _"with your consent, obviously"_ — a local-first consent boundary and persistent software layer for AI agents.

See [docs/design.md](docs/design.md) for the locked v1 architecture specification: the consent boundary, disclosure tiers, input constraints, two-layer `Signal<T>` / vanilla RxJS+React runtime, agent release policy, application DIFC, and NAS Demo roadmap.

## Workspace Layout

```
wyco/
├── Taskfile.yml          # Task runner entry points
├── pnpm-workspace.yaml   # Workspace globs: apps/*, packages/*
├── tsconfig.base.json    # Shared strict ESM TypeScript config
├── docs/
│   └── design.md         # Locked v1 architecture specification
├── apps/
│   ├── daemon/           # @wyco/daemon — Node/Hono control plane, gate, approvals, projector, DIFC, codegen
│   ├── mcp-server/       # @wyco/mcp-server — MCP front-end for external agent harnesses (M5)
│   └── web-ui/           # @wyco/web-ui — Trusted Shell + sandboxed iframe host (M5)
└── packages/
    ├── core/             # @wyco/core — Canonical Zod contracts, Signal<T>, wyco.json, wire frames
    ├── evals/            # @wyco/evals — Local/remote LLM authoring benchmark suite
    └── shared/           # @wyco/shared — Shared utilities (placeholder)
```

All packages are ESM (`"type": "module"`), compiled with `tsc` to `dist/`, and currently `private: true`.

## Prerequisites

- **Node.js ≥ 22.6** (native TypeScript type-stripping and built-in `node --test`)
- **pnpm 12.30.1** (pinned via `packageManager` in root `package.json`)
- **Deno** (required for M4 `--deny-all` watcher workers)
- **Chrome or Chromium** (optional — lets agents see whether a view they wrote works. Set `WYCO_BROWSER` if it is not on your `PATH`)
- **[Task](https://taskfile.dev)** (optional — root `package.json` scripts mirror every task with plain `pnpm`)

## Commands

```sh
pnpm install       # Install workspace dependencies (or: task install)
pnpm build         # Build all packages and apps in topological order (or: task build)
pnpm typecheck     # Type-check all packages and apps (or: task typecheck)
pnpm test          # Run unit tests across the workspace (or: task test)
pnpm eval          # Run wyco authoring evals against local/remote LLM (or: task eval)
pnpm dev           # Run dev watchers in parallel (or: task dev)
pnpm clean         # Remove dist/ output everywhere (or: task clean)
```

### Running Evaluations

`@wyco/evals` targets any OpenAI-compatible endpoint (defaulting to `http://127.0.0.1:8080/v1` and auto-detecting the loaded model from `GET /v1/models`):

```sh
pnpm eval
WYCO_EVAL_BASE_URL=http://127.0.0.1:8080/v1 WYCO_EVAL_TASKS=plan-nas-dashboard,watcher-nas-alerts pnpm eval
```

JSON reports are written to `packages/evals/results/` (gitignored).

To compare views written with and without Recharts and Tailwind, using wyco's own compiler and render check:

```sh
WYCO_EVAL_RUNS=4 pnpm --filter @wyco/evals eval:views
```

## Running the Demo

```sh
pnpm demo
```

This builds everything and starts the daemon with the sources in `examples/servers/wyco.yaml`. Open the **pairing link** it prints to sign your browser in to the Trusted Shell. Each link works once, for 5 minutes. If you need another, or an agent started the daemon in the background:

```sh
pnpm shell:pair
```

Then try the **Desk** example (live weather and this computer's load) or the **Home NAS** example (a mock NAS with a background program).

## Adding a Source

Every source is an MCP server listed in `wyco.yaml`. `@wyco/sdk` adds labels, effects and disclosure tiers:

```ts
import { capability, createServer } from '@wyco/sdk'
import { z } from 'zod'

const mail = createServer('mail', { description: 'My mail' })

mail.register(
  capability('inbox', {
    description: 'Messages in the inbox, newest first',
    labels: ['sensitive', 'untrusted'], // private, and written by others
    input: z.object({}),
    output: z.array(z.object({ from: z.string(), subject: z.string(), body: z.string() })),
    tiers: { count: { reduce: 'count' }, headers: { fields: ['from', 'subject'] }, full: '*' },
    handler: async () => readInbox(),
  })
)

await mail.serve()
```

Labels are yours to get right: `sensitive` for private output, `external` if the input leaves this computer, `untrusted` if others wrote the output, and `effect` for anything that changes something. An unlabelled capability is treated as harmless. For a narrower view that tiers can't express, register a second capability.

Third-party MCP servers work too, and default to `untrusted` and `external`. See `examples/servers/` for weather, host and Brave Search. `examples/servers/offloadr/board` is a view for [offloadr](examples/servers/offloadr/design.md), a separate MCP server that hands coding tasks to a local model.

### Keys

Never write a key in `wyco.yaml`. List its name under the source that needs it:

```yaml
finnhub:
  command: ['node', 'dist/finnhub.js']
  secrets: [FINNHUB_API_KEY]
```

Then supply the value in either of two ways, and restart wyco.

**Save it with wyco.** It asks for the value without showing it, and keeps it out of your shell history:

```sh
pnpm secret FINNHUB_API_KEY
```

`pnpm secret` lists saved names, and `pnpm secret --remove NAME` deletes one. Run `pnpm build` first on a fresh checkout. Values are kept in `~/.wyco/secrets.json`, which only your OS user can read. The file is not encrypted.

**Or set it in the environment** that starts wyco, with an export, direnv or a password manager's run command. This wins over a saved value. Two things to know:

- Agents started from a shell that exports a key inherit it too, and could use it without going through wyco.
- When an agent starts wyco in the background, wyco only gets the variables that agent's app passes on, so an exported key may be missing.

Either way, a source receives only the keys it lists, plus basics such as `PATH`. Put any other settings it needs under `env`.

## Writing Views

Agents get these rules from `wyco.submit_source`. The source of truth is [`packages/core/src/view.ts`](packages/core/src/view.ts).

- Plain HTML elements are already styled, in light and dark.
- **Recharts** draws charts: `import { LineChart } from "recharts"`. Only views that use it carry it.
- **Tailwind** classes work in `className`, but its colours are only wyco's own: `bg-surface`, `text-muted`, `border-line`, `text-good`. A class with no effect is reported as a warning.

When an agent submits a view, wyco opens it in a hidden browser with made-up data and tells the agent what it shows: visible text, how much is drawn, and any problems, such as errors, a blank view, a chart without data, ignored props or unreadable text. Sources are never called and your data is never read. The report is advice and does not block the view. Without a browser it says `not_checked`.

### Developing the Trusted Shell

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
- **Agents** (`~/.wyco/agent-token`, read automatically by the MCP server): read schemas, build apps and request calls. Sensitive results, external calls and side effects wait for you.

To change the default for a tool, set `agent_access` in `wyco.yaml`:

```yaml
overrides:
  list_issues:
    agent_access: { allow_tiers: ['full'] } # no prompt or preview
  delete_repo:
    agent_access: deny
```

An agent with shell access running as your OS user may still be able to read wyco's files and credentials.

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
