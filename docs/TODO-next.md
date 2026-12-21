# Next steps after production-readiness (#69)

Concise checklist on `main` (`ad8ace47`). Tick items as they land; link targets are repo paths and CI steps.

- [ ] **macOS harness tests + desktop workflow** — Fix `TestInteractivePTYResizeReplayAndExit` (`apps/harness/internal/terminal/terminal_test.go`: `Resize(132, 43)` then `stty size`; on `macos-latest` PTY size stays `28 90` instead of `43 132`). Then remove `continue-on-error: true` on the `macos` job in `.github/workflows/desktop.yml` (lines 93–96; harness step at lines 117–118: `go vet ./... && go test -timeout 30m ./...`).

- [ ] **Flaky `octo-sidecar` test** — `a_router_that_crashes_after_startup_is_reported_by_notices` in `apps/desktop/src-tauri/sidecar/src/bridge_router_tests.rs` (from ~632; asserts `b.notices().is_empty()` right after `b.url().unwrap()`). Failed once when `cargo test -p octo-sidecar` ran in parallel with `go test -race` under load; passed on rerun. Reproduce locally: `cd apps/desktop/src-tauri && cargo test -p octo-sidecar -- --exact a_router_that_crashes_after_startup_is_reported_by_notices` while harness tests run. CI also runs this in `.github/workflows/desktop.yml` (`ui` job ~88, `macos` job ~129).

- [ ] **C4 — UI test coverage** — Raise coverage for `@octo/ui`: tests live under `packages/ui/src/**/*.test.ts` (runner: `packages/ui/package.json` → `pnpm --filter @octo/ui test`). No coverage gate in CI yet (`pnpm lint` / `pnpm --filter @octo/ui test` in `.github/workflows/desktop.yml` `frontend` job).

- [ ] **C21 — ESLint warnings in UI** — Clear ~193 warnings from `pnpm --filter @octo/ui lint` (`tsc --noEmit && eslint .` in `packages/ui/package.json`). Config: root `eslint.config.mjs`. Top rules today: `@typescript-eslint/no-unnecessary-condition`, `prefer-optional-chain`, `react-hooks/refs`, `react-hooks/set-state-in-effect`, `react-hooks/exhaustive-deps`. Treat `react-hooks/*` ref and effect warnings as compiler-sensitive (they change render behavior); fix carefully.

- [ ] **C7 — sqlx 0.9 + audit ignore** — Upgrade `sqlx` in `apps/router/Cargo.toml` (currently `0.8`) after bumping `rust-toolchain.toml` / CI (`1.90.0` in `.github/workflows/{ci,desktop,harness}.yml` via `dtolnay/rust-toolchain`) to **rustc 1.94+** (needed for sqlx 0.9 per `.cargo/audit.toml` lines 5–7). Refresh `apps/router/.sqlx` (`cargo sqlx prepare`). Remove `RUSTSEC-2026-0459` from `.cargo/audit.toml` `advisories.ignore`. Audit job: `.github/workflows/harness.yml` `audit`.

- [ ] **C14 — LoginSheet resize failures** — `packages/ui/src/components/settings/accounts/LoginSheet.tsx`: xterm `fit` + `s.resize(...).catch(() => undefined)` (lines ~106, ~138) swallows bridge resize errors; surface failures instead of silent no-ops (loaded via `packages/ui/src/components/settings/accounts/AgentLogin.tsx`).

- [ ] **C15 — staticcheck leftovers** — From `apps/harness`: run `staticcheck ./...`. Known items called out in prod-readiness notes: **SA2001** in `apps/harness/internal/orchestrator/acp_orch.go`, **ST1005** in `apps/harness/internal/secrets/secrets.go`, **SA4006** in `apps/harness/internal/orchestrator/readonly_flags.go` (~339, unused `w` in `shellWord` path). Consider adding `staticcheck ./...` to `.github/workflows/harness.yml` `test` job (after `go vet`).

- [ ] **C19 — split `WorkspaceProvider`** — `packages/ui/src/state/workspace/WorkspaceProvider.tsx` is large; split by concern (state vs effects vs context wiring) without changing public exports from `packages/ui/src/state/workspace/`.

- [ ] **C20 — ESLint 10 + TypeScript 7** — Major upgrades in a dedicated PR: root `package.json` / `pnpm-lock.yaml` (`eslint` ^9.39, `typescript-eslint` ^8.74 today), `typescript` in workspace packages, and any breaking rule migrations.

- [ ] **M5 notes tie-break** — Decide product rule when two notes share the same millisecond `updated_at` / `last_read_at`. Sorting: `notemd.Order` in `apps/harness/internal/notemd/notemd.go` (lines 425–448: equal timestamps keep later creation index first). Test documents ambiguity: `apps/harness/internal/orchestrator/m5_notes_test.go` (`TestM5PromptHasAnIndexOfDescriptionsWithinTheBudgetAndNoBodies`, comments ~54–55).

- [ ] **Real-device iPhone pass** — Beyond automated WebKit: `apps/web/scripts/phone-flow.mjs` + `apps/web/scripts/phone-flow.sh` (Playwright 390×844). Manual Safari: safe-area/notch (`apps/web/src/styles.css`, `packages/ui/src/app/phone/useVisualViewport.ts`), Add to Home Screen, physical keyboard, real `cloudflared` tunnel (harness remote access: `apps/harness/docs/remote-access.md`).

- [ ] **Production-readiness master report** — Write a single doc (suggest `docs/production-readiness-report.md`): findings from the #69 stack, what was fixed, what remains (this file), merge SHA `ad8ace47`, and CI posture (`macos` informational until PTY fix).