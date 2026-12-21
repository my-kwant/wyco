# callus

PNPM monorepo for the callus project, orchestrated with [Task](https://taskfile.dev).

## Layout

```
callus/
├── Taskfile.yml          # task runner entry points
├── pnpm-workspace.yaml   # workspace globs: apps/*, packages/*
├── tsconfig.base.json    # shared strict ESM TypeScript config
├── apps/
│   ├── daemon/           # @callus/daemon — background service
│   ├── mcp-server/       # @callus/mcp-server — MCP server
│   └── web-ui/           # @callus/web-ui — frontend (placeholder, see notes)
└── packages/
    ├── core/             # @callus/core — core library
    └── shared/           # @callus/shared — shared utilities
```

All packages are ESM (`"type": "module"`), compiled with `tsc` to `dist/`, and
currently `private: true` (nothing is published).

## Prerequisites

- Node.js ≥ 22.6 (the `dev` scripts rely on native TypeScript type-stripping via `node --watch src/*.ts`)
- pnpm 12.30.1 — pinned via `packageManager` in the root `package.json`; use corepack (`corepack enable`)
- [Task](https://taskfile.dev) for the task runner (optional — the root `package.json` scripts mirror the tasks with plain pnpm)

## Commands

```sh
task install     # pnpm install
task build       # pnpm -r build (all packages/apps)
task typecheck   # pnpm -r --if-present typecheck
task test        # pnpm -r --if-present test (no test scripts yet — add them per package)
task dev         # pnpm -r --parallel --if-present dev (watch mode)
task clean       # remove dist/ output everywhere
```

Equivalent pnpm-only equivalents exist as root npm scripts (e.g. `pnpm build`).

## Notes & next steps

- **Inter-package deps:** when a package needs another, add e.g.
  `"@callus/core": "workspace:*"` to its `package.json` — `pnpm -r` then builds
  them in topological order automatically.
- **web-ui:** currently a plain-TS placeholder (`index.html` + `src/main.ts`).
  Once you pick a framework, swap in Vite (`pnpm add -D vite` in `apps/web-ui`)
  and replace the `build`/`dev` scripts; the DOM lib is already enabled in its
  tsconfig.
- **mcp-server:** placeholder entry point; add `@modelcontextprotocol/sdk` when
  you're ready to implement tools/resources.
- **Tests:** no test scripts are defined yet. When adding them, prefer
  `node --test` (built into Node) so no extra tooling is needed, and the root
  `task test` will pick them up via `--if-present`.
