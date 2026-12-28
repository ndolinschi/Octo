# Monorepo agent instructions

Apps live under `apps/`. Shared frontend lives under `packages/`.

| Part | Path | Stack | Role |
| --- | --- | --- | --- |
| router (Octo) | [`apps/router/`](./apps/router/) | Rust (`octo`) | HTTP proxy, autoroute, budgets, SQLite call history |
| harness | [`apps/harness/`](./apps/harness/) | Go 1.26+ | `harness serve` bridge, orchestrator, ACP agents, per-project SQLite |
| desktop | [`apps/desktop/`](./apps/desktop/) | Vite, React, Tailwind 4, Tauri 2 | UI host; starts harness and optional router sidecars |
| ui | [`packages/ui/`](./packages/ui/) | React | `@octo/ui` shell, chat, editor, tool tabs |
| agent-client | [`packages/agent-client/`](./packages/agent-client/) | TypeScript | Bridge client, reducer, file and LSP helpers |

Docs: [user guide](./docs/user-guide/README.md), [architecture](./docs/ARCHITECTURE.md), [runtime](./docs/SYSTEM.md), [UI components](./packages/ui/COMPONENTS.md). Web client: [`apps/web/`](./apps/web/) (`@octo/web`). Add a shared package only after two apps need the same code.

Per-app instructions: [router](./apps/router/AGENTS.md), [desktop](./apps/desktop/AGENTS.md), [ui](./packages/ui/AGENTS.md), [agent-client](./packages/agent-client/AGENTS.md).

## Verification

| Area | From repo root |
| --- | --- |
| Router | `cargo fmt --check`, `cargo check -p octo`, `cargo clippy -p octo --all-targets -- -D warnings`, `cargo test -p octo` |
| Harness | `cd apps/harness && gofmt -l . && go vet ./... && go test ./...` (add `-race -timeout 30m` before concurrency edits) |
| Frontend | `pnpm lint`, `pnpm format:check`, `pnpm test` |

Workflow detail: `.github/workflows/`. Local stack: `pnpm dev:all` (`scripts/dev.sh`); add `--mock` for the mock model.

## Guardrails

- Separate SQLite and config for harness, router, and desktop.
- No `@tauri-apps/*` in `packages/ui`.
- Router source stays under `apps/router/`.
- User-visible behaviour changes update `apps/harness/docs/`, `apps/router/docs/`, or `docs/user-guide/` in the same commit.
- CI has no real provider keys or vendor agent CLIs. Use `examples/mockllm`, `examples/fakeacp`, and `apps/harness/scripts/e2e-*.sh`.
- Open the monorepo root for rust-analyzer and gopls (`apps/harness/go.mod`).
- Default dock tool tabs: `packages/ui/src/lib/tabFlags.ts` (`DEFAULT_TAB_FLAGS`). Override with `<OctoApp tabs={...} />` or `?tabs=`.

## Git

Branches: `cursor/<short-description>-a705`. PRs target `main`.

Do not commit `target/`, `node_modules/`, `apps/harness/data/`, `apps/desktop/dist/`, or secrets.