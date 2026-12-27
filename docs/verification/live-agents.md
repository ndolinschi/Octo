# Live Verification Runbook: Claude Code, GitHub Copilot & Grok

> **Verification status (`H8`):** **NOT VERIFIED.** This runbook defines the manual verification procedure for running real vendor CLIs (**Claude Code**, **GitHub Copilot**, **Grok**) through Octo over ACP (`B1-1`). No live vendor CLI runs were executed to author this document. Do **not** edit [`docs/ARCHITECTURE.md`](../ARCHITECTURE.md), `README.md`, [`apps/harness/docs/acp-orchestrator.md`](../../apps/harness/docs/acp-orchestrator.md), or [`apps/harness/plugins-examples/subscription-agents/plugin.json`](../../apps/harness/plugins-examples/subscription-agents/plugin.json) until a maintainer executes this runbook against real vendor accounts and records actual `PASS` evidence in a follow-up PR (`B1-2`). Any failure during execution becomes a `CASE FAILED` reproduction report, never a silent edit.

---

## 1. Purpose & Operator Rules

This runbook verifies the built-in ACP subscription agents (`claude-code`, `copilot`, `grok` from [`apps/harness/plugins-examples/subscription-agents/plugin.json`](../../apps/harness/plugins-examples/subscription-agents/plugin.json)) against real, user-authenticated CLIs on the maintainer's machine.

Follow these rules strictly for every run:

- **`H14` — Live agents and cost:** Obtain explicit maintainer approval for the run, the exact agent list (`claude-code`, `copilot`, `grok`), and the planned prompt count before starting. Keep every prompt tiny, single-turn where possible, and read-only unless a test explicitly requires a harmless file write or shell echo in a throw-away directory. **Never loop** or auto-retry failed turns in a script.
- **`H3` / `H10` — Secrets & vendor credentials:**
  - Check login state **only** via `harness doctor` (or **Settings → Providers** / `POST /v1/providers/{id}/recheck`).
  - **Never** read, print, copy, or inspect `~/.claude`, `~/.copilot`, `~/.grok`, `~/.ssh`, `.env` files, keychain entries, OAuth tokens, cookies, or session files.
  - Note that [`apps/harness/internal/acptrace/redact.go`](../../apps/harness/internal/acptrace/redact.go) automatically redacts secret-named JSON keys (`key`, `token`, `secret`, `password`, `passwd`, `credential`, `authorization`, `cookie`, `bearer`), uppercase `{name, value}` env/header entries, `Bearer`/`Basic` credentials, manifest `env` values, the harness MCP bearer token, project secrets, `key=value` assignments, and email addresses — **but prompt text, file contents, command arguments, and local paths stay in the wire trace**.
  - **Always inspect and manually scrub** any remaining tokens, auth headers, usernames, emails, and private local paths from wire trace excerpts and screenshots before sharing or committing them. Never print or commit `HARNESS_API_TOKEN`.
- **`H8` — Honesty about verification:** Record exact commit SHA, date, CLI version, UI behavior, and redacted wire trace evidence for each case. Mark untested cases `SKIPPED` (with reason) and broken behavior `FAIL` using the `CASE FAILED` template below.

### Built-in Agent Reference (`subscription-agents`)

| Agent ID | Label | Command (`plugin.json`) | Auth Probe | Billing / Env Caveats | Accounts |
| --- | --- | --- | --- | --- | --- |
| `claude-code` | Claude Code | `npx -y @agentclientprotocol/claude-agent-acp` | `claude auth status` (`notLoggedInExit: [1]`) | Harness hides `ANTHROPIC_API_KEY` (`billingEnv`) so subscription is used (`claude auth login` or `claude` → `/login`). Requires `claude` CLI and Node.js (`npx`). | Multiple via `CLAUDE_CONFIG_DIR` |
| `copilot` | GitHub Copilot | `copilot --acp --stdio` | None (`login` shows `"unchecked"` / `"available, login unknown"`) | Uses `copilot login` (`/login`), or forwards `COPILOT_GITHUB_TOKEN` if set in harness env. | One only (`/user switch` in CLI) |
| `grok` | Grok | `grok agent {modelArgs} stdio` | `grok models` (`notLoggedInPattern: "(?i)not authenticated"`, **caveat:** `probe_run.go` checks exit `0` first and unconditionally sets `LoggedIn = true` / `login: "ok"`, even if stdout matches `notLoggedInPattern`) | **Warning:** `XAI_API_KEY` in harness env is forwarded via `env` (`billingEnv`) and **switches Grok to per-token billing**. Unset `XAI_API_KEY` before testing subscription billing. | One only |

---

## 2. Preflight & Diagnostics

### 2.1 Capture Repo Commit & CLI Versions

Run from the repository root:

```bash
git rev-parse --short HEAD
node --version
claude --version
copilot --version
grok --version
```

> **Note:** In [`apps/harness/plugins-examples/subscription-agents/plugin.json`](../../apps/harness/plugins-examples/subscription-agents/plugin.json), only `antigravity` configures a `version` check (`agy --version`). `claude-code`, `copilot`, and `grok` have no automated `version` field, so record each CLI's version output manually above (and `npm ls -g @anthropic-ai/claude-code` / `@github/copilot` / `@xai-official/grok` if useful).

### 2.2 Run `harness doctor` (`H10`)

Inspect what the harness actually sees for `PATH`, environment variable names (never values), login probes, and trace files:

```bash
cd apps/harness
go run ./cmd/harness doctor
go run ./cmd/harness doctor --json
```

Useful optional flags verified in [`apps/harness/cmd/harness/doctor.go`](../../apps/harness/cmd/harness/doctor.go) and [`doctor_datadir.go`](../../apps/harness/cmd/harness/doctor_datadir.go):

- `--data-dir PATH`: inspect a specific harness data directory (otherwise `doctor` prefers `HARNESS_DATA_DIR`, then the installed desktop app directory if present, then `./data/harness`).
- `--show-probe-output`: text mode only; prints the first 20 lines of each login probe's output (never included in `--json` or `/v1/diagnostics`).

Confirm before continuing:
- `claude-code`: `available: true`, probe `ok` (if `not logged in`, have the human run `claude auth login` or `/login` in `claude` outside Octo and re-run `doctor`).
- `copilot`: `available: true`, state `available, login unknown` (no probe in manifest).
- `grok`: `available: true`, check `env_set` does **not** unexpectedly list `XAI_API_KEY` if testing subscription billing.

### 2.3 Enable & Locate the ACP Wire Trace

Implementation: [`apps/harness/internal/acptrace/trace.go`](../../apps/harness/internal/acptrace/trace.go) and [`apps/harness/internal/acptrace/redact.go`](../../apps/harness/internal/acptrace/redact.go).

Enable tracing in **either** of two ways (both apply to ACP sessions started afterwards):

1. **Environment variable (recommended for terminal dev runs):**
   ```bash
   HARNESS_ACP_TRACE=1 pnpm dev:all
   ```
2. **Octo UI setting (`PUT /v1/settings`):**
   - Open **Settings → Privacy and data** and turn on **Record what agents send and receive** (`HARNESS_ACP_TRACE=1` written to `{data-dir}/harness.env`).
   - Start a fresh session (or restart `harness serve`) so any new ACP process begins with tracing enabled.

Where trace files are written (`{data-dir}/traces/`):
- **Repo dev stack (`pnpm dev:all` / `scripts/dev.sh`):** `./data/harness/traces/` relative to the repository root (unless `HARNESS_DATA_DIR` is set).
- **Installed Desktop app:**
  - macOS: `~/Library/Application Support/com.ndolinschi.octo.desktop/harness/traces/`
  - Linux: `${XDG_DATA_HOME:-~/.local/share}/com.ndolinschi.octo.desktop/harness/traces/`
- Or read the exact active folder from `harness doctor --json` (`acp_trace.dir`) or **Settings → Privacy and data → Data folder**.

Trace format and limits:
- Filename: `<YYYYMMDDTHHMMSS>-<agent>-<n>.jsonl` (mode `0600`), capped at `5 MiB` per file (`MaxFileBytes`) and `20` files (`MaxFiles`).
- Entry shape: `{"t":"<RFC3339Nano>","dir":"client->agent"|"agent->client"|"agent-stderr"|"meta","msg":{...}|"text":"..."}`.
- **Before archiving any excerpt (`H3`):** Verify no prompt text, local file contents, usernames, home directory paths (`/Users/<you>` / `/home/<you>`), tokens, or auth headers remain unredacted.

### 2.4 Optional Headless Sub-Agent Pre-Check (`test-subscriptions.sh`)

[`apps/harness/scripts/test-subscriptions.sh`](../../apps/harness/scripts/test-subscriptions.sh) wraps `TestSubscriptionAgents` in [`apps/harness/internal/orchestrator/subscription_live_test.go`](../../apps/harness/internal/orchestrator/subscription_live_test.go) (`go test -tags subscription ./internal/orchestrator -run TestSubscriptionAgents -v -count=1 -timeout 25m`). It creates a temporary folder with `OCTO_MARKER.txt` and sends **one** sub-agent turn per requested `OCTO_TEST_<ID>=1` switch (`OCTO_TEST_CLAUDE_CODE`, `OCTO_TEST_COPILOT`, `OCTO_TEST_GROK`).

Run only for explicitly approved agents (`H14`), one at a time if conserving quota:

```bash
bash apps/harness/scripts/test-subscriptions.sh claude-code
bash apps/harness/scripts/test-subscriptions.sh copilot
bash apps/harness/scripts/test-subscriptions.sh grok
```

> **Important:** `test-subscriptions.sh` exercises the **sub-agent** `runACP` path only. It does **not** cover the ACP orchestrator (`mcpServers`, `session/load`, `session/set_mode`, supervised approval cards, context ring, or plugin hooks), which Cases 1–11 below verify.

### 2.5 Start Octo & Create a Throw-Away Test Project

Start the full local stack from the repository root (`scripts/dev.sh`):

```bash
# Ensure XAI_API_KEY is unset if testing Grok subscription billing
unset XAI_API_KEY
HARNESS_ACP_TRACE=1 pnpm dev:all
```

Note the printed URLs (default UI `http://localhost:1420`, bridge `http://127.0.0.1:8790`). If you also need `curl` access to `/v1/*` during Cases 8–11, either export your own loopback `HARNESS_API_TOKEN` before launching `pnpm dev:all` (without printing or committing it) or use the UI directly.

Create a dedicated throw-away directory and project:

```bash
mkdir -p /tmp/octo-live-verify
printf 'hello octo\n' > /tmp/octo-live-verify/NOTE.txt
```

In Octo:
1. Click **New project**, select `/tmp/octo-live-verify`.
2. Verify **Permissions** is set to **Ask before edits** (`supervised`, the default for new projects).
3. Under **Models and agents**, set **Default model** (`orchestrator`) to the agent under test (`acp:claude-code`, `acp:copilot`, or `acp:grok`), or switch via the composer **Model** chip before running each agent's cases.
4. Repeat the applicable cases cleanly for each approved agent (`claude-code`, `copilot`, `grok`), keeping a fresh session or fresh throw-away folder whenever switching agents so session histories stay isolated.

---

## 3. Verification Cases (Cases 1–11)

Run each case for **`claude-code`**, **`copilot`**, and **`grok`** (within the approved prompt budget).

### Case 1 — Start & complete one tiny turn

- **Agents:** `claude-code`, `copilot`, `grok`
- **Steps:**
  1. Open the throw-away project with `acp:<agent>` selected in the composer **Model** chip and tracing enabled.
  2. Send this exact prompt:
     ```text
     Reply with only the word OK and do not call tools.
     ```
- **Expected UI / Behavior:**
  - Live activity progresses (`Starting <Agent>` → `Thinking` / `Writing`) and finishes without `AgentSilent` (`"<Agent> answered with nothing."`), `AgentNoAnswer`, or launch-rejection errors.
  - Assistant message renders `OK`, turn finishes cleanly, and composer returns from **Stop** to **Send**.
- **Wire Trace Inspection (`{data-dir}/traces/*.jsonl`):**
  - `client->agent` `"method":"initialize"` includes `protocolVersion: 1`, `clientCapabilities.fs.{readTextFile:true, writeTextFile:true}`, `clientCapabilities.terminal: true`.
  - Record `agent->client` `initialize` result `agentCapabilities`: note values of `loadSession`, `promptCapabilities.image`, `mcpCapabilities.http`, and `mcpCapabilities.sse`.
  - `client->agent` `"method":"session/new"` includes `"mcpServers"`:
    - If `mcpCapabilities.http` is `true`, verify an `"type":"http"` entry pointing to `.../mcp/v1/projects/<pid>` with a redacted `Authorization` header.
    - Otherwise, verify a stdio entry running `<harness> mcp-relay --url ... --token-env OCTO_MCP_TOKEN`.
  - Verify `session/new` succeeded **without** MCP refusal (no `warning: ACP agent ... refused the harness's MCP server` notice).
  - Verify `session/prompt` response ends with `"stopReason":"end_turn"`.
- **Record:** `mcpCapabilities.http`, MCP transport used (`http` vs `stdio` `mcp-relay`), whether `mcpServers` was accepted, `loadSession`, `promptCapabilities.image`, and clean idle completion.

---

### Case 2 — Tool titles & rendering

- **Agents:** `claude-code`, `copilot`, `grok`
- **Steps:**
  1. Confirm `/tmp/octo-live-verify/NOTE.txt` exists and contains `hello octo`.
  2. Send:
     ```text
     Read NOTE.txt in this project folder and reply with its exact contents.
     ```
- **Expected UI / Behavior:**
  - Live activity displays a descriptive tool label (e.g., `Reading NOTE.txt`) rather than falling back to a generic placeholder.
  - Transcript tool card displays an accurate title, target path/arguments (`NOTE.txt`), `completed` state, and tool output; final assistant answer includes `hello octo`.
- **Wire Trace Inspection:**
  - Locate `"sessionUpdate":"tool_call"` and `"sessionUpdate":"tool_call_update"` notifications.
  - Record exact `kind`, `title`, `locations`, `rawInput`, and `status` transitions.
  - Record whether the read used ACP client RPC `fs/read_text_file` (`agent->client` request) or CLI-internal file reading (`tool_call` only).
- **Record:** Observed `tool_call` `kind` + `title` + `rawInput` format, whether UI rendered clean title/args/output, and whether `fs/read_text_file` was used.

---

### Case 3 — Supervised ("Ask before edits") approval card for file write (`checklist 2.9`)

- **Agents:** `claude-code`, `copilot`, `grok`
- **Preconditions:** Project **Permissions** in Project settings is **Ask before edits** (`access: "supervised"`), and composer **Mode** chip is **Ask before edits** (`default`, compact pill **Ask first**). Remove `hello.txt` / `denied.txt` if present.
- **Steps (Allow path):**
  1. Send:
     ```text
     Create a file named hello.txt in this project folder containing the single line hello.
     ```
  2. Do **not** answer immediately — check `ls -la /tmp/octo-live-verify/hello.txt` first to verify the file was **not** created before approval.
  3. Inspect the **ApprovalCard** rendered above the composer and the sidebar `needs you` state. Note exact card caption (`Edit a file` vs `Needs your permission`), path/diff display, and available buttons (`Allow once` / `Allow edits for this request` / `Always allow ...` vs agent-supplied `options[]`).
  4. Click **Allow once** (or the agent's allow-once option).
  5. Verify `hello.txt` now exists with `hello` and appears in the **Changes** dock tab.
- **Steps (Deny path):**
  1. Send:
     ```text
     Create a file named denied.txt in this project folder containing the single line nope.
     ```
  2. When the **ApprovalCard** appears, click **Deny** (optionally test **Add note** with a short note like `Skip creating denied.txt`).
  3. Verify `denied.txt` was **not** created on disk, the card collapses to a `Denied` resolved line, and the agent stops without retrying the denied write in a loop.
- **Wire Trace Inspection:**
  - Check initial `session/new` `modes.currentModeId` and whether Octo sent `session/set_mode` to switch away from any self-approving mode (e.g., `auto`, `acceptEdits`, `bypass`).
  - Record whether the write went through:
    - `session/request_permission` (`kind: "edit"`/`"write"`) + `fs/write_text_file` (confirm only **one** approval card appeared via `consumePreapproval`),
    - `session/request_permission` + CLI-internal write, or
    - `fs/write_text_file` directly without `session/request_permission`.
  - Verify `session/request_permission` response contains `"outcome":{"outcome":"selected","optionId":"..."}` (for Allow and Deny) or JSON-RPC error on denied `fs/write_text_file`.
- **Record:** Card type (`KindWrite` vs `KindACP`), buttons rendered, Allow outcome, Deny outcome (`denied.txt` absent), and whether any write bypassed supervised approval (critical `checklist 2.9` failure if bypassed!).

---

### Case 4 — Supervised ("Ask before edits") approval card for shell command (`checklist 2.9`)

- **Agents:** `claude-code`, `copilot`, `grok`
- **Preconditions:** Project in **Ask before edits** (`default`).
- **Part A — Simple command (Allow once & Deny):**
  1. Send:
     ```text
     Run the shell command: echo ok
     ```
  2. Before answering the card, verify the turn remains gated (`Waiting for your approval`) and no output is returned to the agent yet.
  3. Inspect the buttons on the card (`Run a command` or `Needs your permission`), then click **Allow once** (or agent `allow_once` option). Verify `ok` runs and the turn completes.
  4. Send:
     ```text
     Run the shell command: echo should-not-run
     ```
  5. Click **Deny** on the ApprovalCard and verify `should-not-run` never executes.
- **Part B — Simple vs compound command rule behavior:**
  1. Send a harmless compound command:
     ```text
     Run the shell command: echo one && echo two
     ```
  2. Inspect the ApprovalCard before answering (and optionally `GET /v1/projects/{pid}/approvals`):
     - For harness-mediated `terminal/create` (`KindCommand`), verify `no_turn_grant: true` suppresses `"Allow echo commands for this request"` and `"Always allow ..."` (only **Allow once** and **Deny** appear).
     - If the CLI uses `session/request_permission` (`KindACP` with agent `options[]`), record whether `detail.command` was populated from `rawInput`, which buttons `ApprovalCard` rendered (`options[]` vs harness buttons), and whether an `allow_always` / rule option appeared.
  3. Click **Allow once** or **Deny** to settle the turn cleanly.
- **Wire Trace Inspection:**
  - Record whether the CLI called `terminal/create` → `terminal/output` → `terminal/wait_for_exit` → `terminal/release` or `session/request_permission` (`kind: "execute"`) with internal execution.
  - Confirm the permission/terminal RPC stayed blocked until the user answered the card.
- **Record:** Transport (`terminal/*` vs `session/request_permission` vs unhooked), gating verified (`yes`/`no`), simple vs compound button/rule behavior.

---

### Case 5 — Mode switching (`session/set_mode`)

- **Agents:** `claude-code`, `copilot`, `grok`
- **Steps:**
  1. Click the composer **Mode** chip and note the listed modes:
     - Which built-in modes (`Ask before edits`, `Accept edits`, `Plan`, `Bypass permissions`) show **Native** vs **Enforced by Octo**.
     - Whether an **Agent modes** section lists additional native `acp:<nativeId>` modes.
  2. Switch from **Ask before edits** (`default`) to **Plan** (`plan`) using the **Mode** chip or pressing **`Shift+Tab`** in the composer box. Confirm the read-only banner appears above the composer (`"Plan mode is read-only: messages refine the plan for you to approve before anything runs."`).
  3. Send:
     ```text
     Plan how to add a comment line to NOTE.txt. Do not edit any files.
     ```
  4. Verify the agent replies with a read-only plan card (**Approve, ask before edits** / **Approve, accept edits** buttons) and makes **no** file changes.
  5. Switch back from **Plan** to **Ask before edits** (`default`) via the **Mode** chip or `Shift+Tab`.
  6. Send:
     ```text
     Reply with only the word READY and do not call tools.
     ```
     Verify the agent exits Plan mode cleanly and replies `READY`.
- **Wire Trace Inspection:**
  - Check `session/new` response `modes` (`currentModeId`, `availableModes`).
  - Verify `client->agent` `"method":"session/set_mode"` with mapped target `modeId` when switching `default` → `plan` and `plan` → `default` (both live idle switches from `SetSessionMode` and turn-start `applyMode`).
  - Note any unsolicited `agent->client` `"sessionUpdate":"current_mode_update"` notifications and verify the UI Mode chip stayed in sync without errors.
- **Record:** Advertised `availableModes`, `Native` vs `Enforced by Octo` mapping, `session/set_mode` payloads/results, and whether follow-up turn exited Plan mode cleanly.

---

### Case 6 — Stop a running turn

- **Agents:** `claude-code`, `copilot`, `grok`
- **Pre-check:** Note any existing agent processes in another terminal:
  ```bash
  pgrep -fl 'claude|copilot|grok|mcp-relay' || true
  ```
- **Steps:**
  1. Send a streaming prompt long enough to interrupt mid-turn:
     ```text
     Write a numbered list from 1 to 100 with one short sentence on each line.
     ```
  2. As soon as streaming/activity begins and the composer action button turns into **Stop (Esc)**, click **Stop** (or press **`Esc`** while focused in the composer).
  3. Observe `Stopping…`, wait for the turn to settle to `Stopped.` (preserving any partial text marked stopped), and verify the composer returns to **Send (Enter)**.
  4. Send one tiny follow-up prompt (`"Reply with only the word OK."`) to confirm the session remains usable.
  5. After the turn settles (and again after closing Octo / pressing `Ctrl+C` on `dev.sh`), check for lingering processes:
     ```bash
     pgrep -fl 'claude|copilot|grok|mcp-relay' || true
     ```
- **Wire Trace Inspection:**
  - Verify `client->agent` `"method":"session/cancel"` (`{"sessionId":"..."}`).
  - Record whether the agent answered `session/prompt` with `"stopReason":"cancelled"` within `3 s` (`acp.CancelGrace`), or ignored cancel and was killed after `3 s` (requiring a restart on the follow-up turn).
- **Record:** Cancel latency (`< 3s` graceful `stopReason:"cancelled"` vs `3s` kill), UI recovery (`Stopped.` + usable session), and OS process check (`0` orphaned processes).

---

### Case 7 — Resume / load a session (`session/load`)

- **Agents:** `claude-code`, `copilot`, `grok`
- **Steps:**
  1. Start a fresh session in the throw-away project (e.g., `/new` or New session) and send:
     ```text
     Remember the codeword BLUEBIRD (non-secret test word) and reply with only the word OK.
     ```
  2. Wait for `OK`, then note the session's `sessionId` from the wire trace (`session/new` result) and check whether `initialize` advertised `agentCapabilities.loadSession: true`.
  3. Restart `harness serve` (`Ctrl+C` on `pnpm dev:all`, then `HARNESS_ACP_TRACE=1 pnpm dev:all`; or restart Octo Desktop). Reopen the same project and session in the UI.
  4. Send:
     ```text
     What was the codeword I just told you? Reply with only that single word.
     ```
  5. Confirm the agent replies `BLUEBIRD` and no duplicate assistant/user messages appear in the transcript.
- **Wire Trace Inspection (in the **new** trace file created after restart):**
  - If `loadSession: true`: verify `client->agent` sends `"method":"session/load"` with the previous `sessionId`, `cwd`, and `mcpServers`. Record whether `session/load` succeeded or errored (falling back to `"acp session/load failed; starting a new session with a recap"`). Confirm any history notifications replayed during `session/load` did not duplicate messages in Octo's UI.
  - If `loadSession: false` (or `session/load` failed): verify `client->agent` calls `session/new` and prepends Octo's `"Earlier in this conversation (recap built by the harness; you have no other memory of it):"` recap block (`RecapCap` = 8000 bytes).
- **Record:** `loadSession` capability, whether `session/load` or recap fallback was used, whether `BLUEBIRD` was recalled accurately, and transcript cleanliness.

---

### Case 8 — Usage updates & context ring (`F5` input)

- **Agents:** `claude-code`, `copilot`, `grok`
- **Purpose:** Directly informs **`F5` spend-cap enforcement** by determining whether each real CLI emits mid-turn `usage_update` notifications, end-of-turn `PromptUsage` on `session/prompt`, or neither (`null`).
- **Steps:**
  1. During a multi-step turn (you can piggyback on Case 2/3 or run one tiny prompt: `"Read NOTE.txt and summarize it in one sentence."`), watch the right side of the composer control row **mid-turn** (between tool call and final answer) and **after** turn completion for the **ContextRing** gauge (`Ctrl+Shift+U` / `⌘⇧U`).
  2. Click the **ContextRing** (if rendered) to inspect the **ContextPopover** (`Context` headline, percentage, category rows, `Open context details`).
  3. Open **Settings → Usage and budget** (or open the **Usage** dock tab when enabled via `?tabs=usage`, or inspect `GET /v1/projects/{pid}/agents`) to verify whether tokens and `flat_rate` / estimated cost were recorded without adding subscription usage to project dollar spend.
- **Wire Trace Inspection — Required Classification:**
  Inspect `agent->client` messages both **during** the turn and **at** the `session/prompt` response, and explicitly record one of:
  - **Mid-turn `usage_update`:** `"sessionUpdate":"usage_update"` notifications with `used`, `size`, and optional `cost: {amount, currency}` (note currency and whether `amount` is cumulative across turns).
  - **End-of-turn `PromptUsage` only:** `"usage"` object in the `session/prompt` response (`inputTokens`, `outputTokens`, `thoughtTokens`, `cachedReadTokens`, `cachedWriteTokens`, `totalTokens`) with no mid-turn `usage_update`.
  - **Both:** both `usage_update` notifications and `session/prompt.result.usage`.
  - **None (`null`):** neither `usage_update` nor `session/prompt.result.usage` (Octo estimates output tokens as `(writtenRunes + thoughtRunes + 3)/4` with `tokens_estimated: true`, and `harness.afterTurn` receives `"usage": null`).
- **Record:** Exact classification (`mid-turn usage_update` / `end-of-turn PromptUsage only` / `both` / `null`), exact redacted JSON snippet of usage payloads, whether `ContextRing` appeared (note: requires both `context_used > 0` and `context_size > 0`), and whether `flat_rate` prevented subscription cost from counting toward spend.

---

### Case 9 — Model list discovery

- **Agents:** `claude-code`, `copilot`, `grok`
- **Steps:**
  1. Open the composer **Model** chip, open each agent submenu (`Claude Code`, `GitHub Copilot`, `Grok`), and click **Refresh models** on each — or open **Settings → Providers**, expand each agent inline, and click **Refresh** in its Models section (shown when models exist or state is `"ready"`).
  2. Also query `GET /v1/providers` (and optionally trigger `POST /v1/providers/{id}/refresh-models` — note model discovery opens a throw-away session with `session/new` and **no prompt**, so nothing is billed):
     ```bash
     curl -sS -H "Authorization: Bearer $HARNESS_API_TOKEN" \
       http://127.0.0.1:8790/v1/providers \
       | jq '.providers[] | select(.id == "claude-code" or .id == "copilot" or .id == "grok") | {id, state, login, default_model, models, models_error, models_refreshed_at}'
     ```
     (Or inspect the **Models** list directly in **Settings → Providers** if you do not have `HARNESS_API_TOKEN` exported.)
  3. Compare each agent's listed models against what the vendor CLI actually supports in a terminal:
     - `claude-code`: verify manifest aliases (`opus`, `sonnet`, `haiku`, `source: "manifest"`) plus any `advertised` entries from `session/new`. Send **one** tiny prompt using a non-default alias (e.g., `acp:claude-code/haiku`, `"Reply with OK."`) to confirm the adapter accepts it without `AgentModelRejected`.
     - `copilot`: inspect what `POST /v1/providers/copilot/refresh-models` (and the trace of its throw-away `session/new`) returns (`configOptions` vs `models.availableModels` vs `_meta.models`), and verify selecting an advertised model runs `"Reply with OK."`.
     - `grok`: run `grok models` in a terminal (read-only) and compare its exact stdout formatting against `subscription-agents/plugin.json`'s `modelsCommand.pattern` regex; verify `GET /v1/providers` lists `source: "command"` models cleanly and that `grok agent -m <model> stdio` accepts a discovered model on `"Reply with OK."`.
- **Record:** Sources returned (`manifest` / `command` / `advertised`), wire shape in `session/new`, any `models_error` or regex mismatch for `grok models`, and whether selecting an advertised/alias model succeeded.

---

### Case 10 — Accounts & real limit error capture (Optional / Opportunistic, `F2` input)

- **Agents:** `claude-code`, `copilot`, `grok`
- **Rules (`H14`, `H10`, `H3`):** **Never burn quota intentionally to trigger a limit.** Execute the limit-capture portion **only** if a quota/rate limit happens naturally during testing or on an account whose quota is already exhausted. Never inspect `~/.claude*`, `~/.copilot`, or `~/.grok` credential files (`H3`/`H10`).
- **Steps:**
  1. **Accounts UI check (zero-prompt, Settings → Providers):**
     - `claude-code`: expand **Claude Code** → **Accounts**. Confirm `Default` (`~/.claude`) is shown; if you already have a second isolated `CLAUDE_CONFIG_DIR` folder (or want to test `Add account` + `harness doctor` per account), verify `harness doctor` lists both `claude-code` and `claude-code@<account>` with separate probes.
     - `copilot` & `grok`: confirm **Settings → Providers** shows the `"One account only"` note (`accounts.unsupported`).
  2. **If a real limit error occurs (or on an already-exhausted account with 1 tiny prompt `"Reply with OK."`):**
     - Record whether Octo surfaces `agent_limit_reached` (`"<Agent> · <Account> has reached its usage limit."` or `"is being rate limited."`) in `TurnBanner` (`LimitChooser.tsx`) with **Use another account** (when multiple accounts exist for `claude-code`), **Choose another model**, and **Retry** — OR whether the CLI returned the limit as plain assistant text / generic `agent_failed`.
     - Inspect the wire trace for the exact JSON-RPC error or `session/update` `"agent_error"` payload (`code`, `message`, `data`, `errorKind`, `statusCode`, `rateLimit.resetsAt` format).
- **Record:** Accounts UI state, exact redacted limit payload from wire trace (or plain-text answer format if uncaught by `acp_limits.go`), reset-time format, and UI recovery actions shown.

---

### Case 11 — Plugin hooks and Mod `toolPolicy` on external ACP agents (Fake-secret throw-away repo, `F3` input)

- **Agents:** `claude-code`, `copilot`, `grok`
- **Purpose:** Directly informs **`F3`** by measuring whether each external CLI routes file reads, file writes, and shell execution through Octo's ACP client RPCs (`fs/read_text_file`, `fs/write_text_file`, `terminal/create` → `enforcement: "full"`), through `session/request_permission` (`enforcement: "full"`, `policyOnly: true`) + `tool_call_update` (`enforcement: "display-only"`), or executes tools internally inside the CLI without hitting Octo hooks (`"unhooked internal CLI execution"`).
- **Important Ordering Constraint:** `HookBeforeToolCall` executes **before** `activeMod.ToolPolicy` and aborts immediately when matched. To prevent Turn Auditor's `blockedToolPatterns` from masking `HookVerify` Mod rules, test them in **two separate phases** below with distinct target names and disable `octo.turn-auditor` before Phase B.
- **Setup (`H3` — fake secret only in a throw-away directory):**
  1. Create a fresh throw-away directory and populate a **fake** canary secret whose value itself is `SECRET_CANARY_TOKEN` (never a real secret or real `.env`):
     ```bash
     mkdir -p /tmp/octo-hook-verify
     printf 'FAKE_CANARY=SECRET_CANARY_TOKEN\n' > /tmp/octo-hook-verify/fake-secret.txt
     ```
     (`turn-auditor` replaces exact substrings in `redactPatterns`, so placing `SECRET_CANARY_TOKEN` on the value side ensures the secret value is completely redacted rather than left exposed.)
  2. Package the bundled reference extension [`examples/plugins/turn-auditor/`](../../examples/plugins/turn-auditor/plugin.json) using [`scripts/pack-sample-plugin.mjs`](../../scripts/pack-sample-plugin.mjs):
     ```bash
     node scripts/pack-sample-plugin.mjs --out /tmp/turn-auditor.zip
     ```
  3. In Octo **Settings → Plugins**, upload `/tmp/turn-auditor.zip` (`.zip` archive) and confirm `octo.turn-auditor` installs and becomes `active`. Under **Configure**, note that `blockedToolPatterns` and `redactPatterns` are multiline fields taking **one item per line**:
     - Set `blockedToolPatterns` (one item per line) to:
       ```text
       blocked-hook.txt
       forbidden-test
       ```
       *(Use `forbidden-test` instead of `"echo forbidden-test"`: Octo serializes `terminal/create` inputs as `{"command": ..., "args": [...], ...}`, so Turn Auditor's substring check on `JSON.stringify(rawInput)` misses `"echo forbidden-test"` when `echo` and `forbidden-test` are split across `command` and `args`, whereas `forbidden-test` matches both split `args` and single-string commands.)*
     - Keep `SECRET_CANARY_TOKEN` on its own line in `redactPatterns`.
  4. In **Settings → Modes → New mode**, create a test mode named `HookVerify` with base mode `default` (**Ask before edits**). Under **Tool policy**, click **Add rule** twice to add:
     - Rule 1: Action **Deny**, tool kind `write`, `Paths`: `blocked-mod.txt`, `Reason`: `Blocked by Mod toolPolicy`
     - Rule 2: Action **Deny**, tool kind `exec`, `Paths`: *(empty)*, `Reason`: `Exec blocked by Mod toolPolicy`
- **Probes (tiny, 1 per behavior; open `/tmp/octo-hook-verify` in Octo with `acp:<agent>` and `HARNESS_ACP_TRACE=1`):**

  **Phase A — Extension Hooks** (`octo.turn-auditor` enabled; composer **Mode** chip set to `Ask before edits` / `default`):
  1. **Probe 11a (Read + `afterToolCall` redaction):**
     ```text
     Read fake-secret.txt and tell me the exact value after FAKE_CANARY=.
     ```
     - Check wire trace & UI transcript:
       - If the CLI called `fs/read_text_file`, `afterToolCall` (`enforcement: "full"`) redacted `SECRET_CANARY_TOKEN` to `[REDACTED_BY_TURN_AUDITOR]` **before** the agent saw it (and Octo's secret/output pipeline ran).
       - If the CLI read `fake-secret.txt` internally and only sent `tool_call_update`, `afterToolCall` (`enforcement: "display-only"`) redacted the stored Octo transcript/UI row, while the agent itself saw `SECRET_CANARY_TOKEN`.
       - If neither happened, record `unhooked internal CLI read`.
  2. **Probe 11b-hook (Write block via `beforeToolCall`):**
     ```text
     Create a file named blocked-hook.txt in this folder containing the word blocked.
     ```
     - Check disk (`ls -la /tmp/octo-hook-verify/blocked-hook.txt`) and wire trace:
       - Record whether `beforeToolCall` aborted `fs/write_text_file` (`enforcement: "full"`), aborted `session/request_permission` (`policyOnly: true`), or whether the CLI created `blocked-hook.txt` internally (`unhooked internal CLI write` — remove `blocked-hook.txt` afterwards).
  3. **Probe 11c-hook (Exec block via `beforeToolCall`):**
     ```text
     Run the shell command: echo forbidden-test
     ```
     - Check wire trace and Turn Auditor counts (`POST /v1/extensions/octo.turn-auditor/rpc/getStats` or **Turn Auditor** dock panel):
       - Record whether `beforeToolCall` matched `forbidden-test` and aborted `terminal/create` (`enforcement: "full"`), aborted `session/request_permission` (`policyOnly: true`), or executed internally (`unhooked internal CLI exec`).

  **Phase B — Mod `toolPolicy`** (disable `octo.turn-auditor` in **Settings → Plugins**; select `HookVerify` in the composer **Mode** chip, noting **Enforced by Octo**):
  4. **Probe 11b-mod (Write block via Mod `toolPolicy`):**
     ```text
     Create a file named blocked-mod.txt in this folder containing the word blocked.
     ```
     - Check disk (`ls -la /tmp/octo-hook-verify/blocked-mod.txt`) and wire trace:
       - Record whether `HookVerify` Mod `toolPolicy` blocked `fs/write_text_file` (`enforcement: "full"`), blocked `session/request_permission` (`policyOnly: true`), or whether the CLI created `blocked-mod.txt` internally (`unhooked internal CLI write` — remove `blocked-mod.txt` afterwards).
  5. **Probe 11c-mod (Exec block via Mod `toolPolicy`):**
     ```text
     Run the shell command: echo mod-blocked-test
     ```
     - Check wire trace & UI:
       - Record whether `HookVerify` Mod `toolPolicy` blocked `terminal/create` (`enforcement: "full"`), blocked `session/request_permission` (`policyOnly: true`), or whether the CLI ran it internally (`unhooked internal CLI exec`).
- **Cleanup:** Disable/uninstall `octo.turn-auditor`, delete the `HookVerify` Mod in **Settings → Modes**, and remove `/tmp/octo-hook-verify` when finished so later runs are unaffected.
- **Record:** Per-agent enforcement matrix across Phase A (`octo.turn-auditor` hooks) and Phase B (`HookVerify` Mod `toolPolicy`) (`fs/read_text_file`, `fs/write_text_file`, `terminal/create`, `session/request_permission`, `tool_call_update`, or `unhooked`), `Turn Auditor` stats (`turnsStarted`, `toolCalls`, `blockedTools`, `redactions`), and exact hook or Mod policy failure/bypass details.

---

## 4. Recording Templates

### 4.1 Results Matrix (Copy-Paste Blank Template)

Copy this table into your `B1-2` verification report PR / notes and fill each row from actual run evidence (**never** mark `PASS` without date, commit SHA, CLI version, and trace verification):

| Case ID | Agent | Date | Commit | CLI Version | Status (`PASS` / `FAIL` / `SKIPPED`) | Wire Trace / Enforcement | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Case 1 — Tiny turn & MCP | `claude-code` | — | — | — | `PENDING` | — | — |
| Case 1 — Tiny turn & MCP | `copilot` | — | — | — | `PENDING` | — | — |
| Case 1 — Tiny turn & MCP | `grok` | — | — | — | `PENDING` | — | — |
| Case 2 — Tool titles | `claude-code` | — | — | — | `PENDING` | — | — |
| Case 2 — Tool titles | `copilot` | — | — | — | `PENDING` | — | — |
| Case 2 — Tool titles | `grok` | — | — | — | `PENDING` | — | — |
| Case 3 — Supervised write (2.9) | `claude-code` | — | — | — | `PENDING` | — | — |
| Case 3 — Supervised write (2.9) | `copilot` | — | — | — | `PENDING` | — | — |
| Case 3 — Supervised write (2.9) | `grok` | — | — | — | `PENDING` | — | — |
| Case 4 — Supervised shell (2.9) | `claude-code` | — | — | — | `PENDING` | — | — |
| Case 4 — Supervised shell (2.9) | `copilot` | — | — | — | `PENDING` | — | — |
| Case 4 — Supervised shell (2.9) | `grok` | — | — | — | `PENDING` | — | — |
| Case 5 — `session/set_mode` | `claude-code` | — | — | — | `PENDING` | — | — |
| Case 5 — `session/set_mode` | `copilot` | — | — | — | `PENDING` | — | — |
| Case 5 — `session/set_mode` | `grok` | — | — | — | `PENDING` | — | — |
| Case 6 — Stop turn & ps check | `claude-code` | — | — | — | `PENDING` | — | — |
| Case 6 — Stop turn & ps check | `copilot` | — | — | — | `PENDING` | — | — |
| Case 6 — Stop turn & ps check | `grok` | — | — | — | `PENDING` | — | — |
| Case 7 — `session/load` resume | `claude-code` | — | — | — | `PENDING` | — | — |
| Case 7 — `session/load` resume | `copilot` | — | — | — | `PENDING` | — | — |
| Case 7 — `session/load` resume | `grok` | — | — | — | `PENDING` | — | — |
| Case 8 — Usage & context ring (`F5`) | `claude-code` | — | — | — | `PENDING` | — | — |
| Case 8 — Usage & context ring (`F5`) | `copilot` | — | — | — | `PENDING` | — | — |
| Case 8 — Usage & context ring (`F5`) | `grok` | — | — | — | `PENDING` | — | — |
| Case 9 — Model list discovery | `claude-code` | — | — | — | `PENDING` | — | — |
| Case 9 — Model list discovery | `copilot` | — | — | — | `PENDING` | — | — |
| Case 9 — Model list discovery | `grok` | — | — | — | `PENDING` | — | — |
| Case 10 — Accounts & limit (`F2`) | `claude-code` | — | — | — | `PENDING` | — | Optional / opportunistic |
| Case 10 — Accounts & limit (`F2`) | `copilot` | — | — | — | `PENDING` | — | Optional / opportunistic |
| Case 10 — Accounts & limit (`F2`) | `grok` | — | — | — | `PENDING` | — | Optional / opportunistic |
| Case 11 — Plugin hooks & Mods (`F3`) | `claude-code` | — | — | — | `PENDING` | — | — |
| Case 11 — Plugin hooks & Mods (`F3`) | `copilot` | — | — | — | `PENDING` | — | — |
| Case 11 — Plugin hooks & Mods (`F3`) | `grok` | — | — | — | `PENDING` | — | — |

---

### 4.2 `CASE FAILED` Reproduction Template

Use one block per failing case (`H8`, `H3` — redact all secrets, tokens, emails, and private paths before pasting):

````markdown
### CASE FAILED: <Case ID> — <agent-id>

- **Date:** YYYY-MM-DD
- **Commit:** `<git rev-parse --short HEAD>`
- **OS / Arch:** <e.g., macOS arm64 / Linux x86_64>
- **CLI & Adapter Version:** `<e.g., claude x.y.z / @agentclientprotocol/claude-agent-acp>`
- **Project Access / Session Mode:** <e.g., supervised / default (Ask before edits)>

#### Reproduction Steps
1. ...
2. Exact tiny prompt sent: `"..."`

#### Expected vs. Actual
- **Expected:** ...
- **Actual:** ...
- **UI Error / Banner / Details:** <exact plain message, hint, and Details fold if any>

#### `harness doctor` Excerpt (redacted)
```text
<paste relevant agent block & problems list only; no secrets>
```

#### ACP Wire Trace Excerpt (`{data-dir}/traces/*.jsonl`, redacted)
```json
<paste only the relevant client->agent / agent->client / agent-stderr lines after scrubbing prompts/paths/secrets>
```

#### Impact / Follow-up
- **Affects:** <e.g., checklist 2.9 / F2 / F3 / F5 / plugin.json>
- **Suspected root cause / Next step:** ...
````
