# wyco

> *"with your consent, obviously"* — a local-first consent boundary and persistent software layer for AI agents.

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

## Running the Live NAS Demo

```sh
pnpm demo
```

This builds everything and starts the daemon with the Mock NAS server. Open the **pairing link** it prints to sign your browser in to the Trusted Shell. Each link works once, for 5 minutes. If you need another, or an agent started the daemon in the background:

```sh
pnpm shell:pair
```

In the Trusted Shell, click **Seed NAS Demo App** → **Approve & Freeze Manifest** → **Start Deno Watcher** + **Mount Sandboxed View**.

### Developing the Trusted Shell

Vite proxies to the daemon, which must be told to accept the dev origin:

```sh
WYCO_DEV_ORIGIN=http://localhost:5173 WYCO_CONFIG=examples/mock-nas/wyco.yaml pnpm --filter @wyco/daemon start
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
    agent_access: { allow_tiers: ["full"] } # no prompt or preview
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
