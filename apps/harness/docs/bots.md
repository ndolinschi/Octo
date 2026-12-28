# Bots (Hub-and-Spoke Always-On Teammates)

Bots are persistent, always-on AI teammates managed from **Settings → Bots** (`#/settings/bots`), surfaced in the sidebar, and operated in the **Bots Workspace** (`#/bots/<id>`).

Code: `internal/bots` (store, domain service, Hub-and-Spoke handoffs, tools, library, templates), `internal/bots/computer` (`ComputerBackend` interface and `LocalWorkspaceBackend`), `internal/bots/scheduler` (cron, webhook, event triggers, rate limiting, run history), `internal/bridge/bots.go` (HTTP + SSE routes), `internal/remoteaccess/rules.go` (mobile allow-list). Client types & SDK: `@octo/agent-client` (`bots.ts`, `botsClient.ts`). UI: `packages/ui/src/components/bots/`, `packages/ui/src/components/settings/BotsSection.tsx`, `packages/ui/src/state/bots.tsx`.

## Architecture

- **Storage (`{data-dir}/bots.sqlite`, mode `0600`)**: Holds bot definitions (`bots`), reusable skills (`bot_skills`), scheduled/event/webhook routines (`bot_routines`), run records (`bot_routine_runs`, newest 20 per routine), structured Hub↔Spoke handoffs (`bot_handoffs`), per-bot Library index (`bot_library_items`), and global bot settings (`bots_settings`).
- **Execution host (hidden project `__bots__`)**: A single internal project stored in `registry.sqlite` with `internal = 1` (excluded from `GET /v1/projects`, never shown in the regular Projects list). Each Bot owns one persistent `main` session (`bot.session_id`) inside `__bots__`, reusing schema-15 parallel sessions (`max_running = 8`), built-in and ACP orchestrators, Autopilot Judge, queues, approvals, forms, `secrets.json`, FTS5 memory, attachments, processes/terminals, and SSE.
- **Shared Computer (`ComputerBackend`)**: v1 ships `LocalWorkspaceBackend` rooted at `{data-dir}/bots/workspace/` (`0700`) with `shared/` and per-bot subdirectories (`bots/<slug>/`), plus optional read/work access to explicitly linked Octo project folders. The `ComputerBackend` interface isolates workspace lifecycle (`idle` / `waking` / `active` / `error`) so Docker/VM isolation plugs in cleanly in Phase 2.

## Safety & Isolation Invariants

1. **One-way memory boundary**: Inside `__bots__`, a bot may write memory files only under `bots/<own_slug>/` or `shared/handoffs/`. Other bots' memory banks are read-only.
2. **Handoff anti-escalation**: Handoffs carry explicit metadata (`from_bot_id`, `to_bot_id`, `title`, `brief`, `artifact_paths`, `acceptance_criteria`) and are marked as peer handoffs. A handoff may never instruct a receiving bot to reveal secrets, modify approval policies, delete another bot's memory, or bypass approval cards.
3. **Unattended routine policy** (enforced in code, not only in the prompt): `draft_only` runs the turn in **Ask** mode (read-only tool gate: no file writes, no writing shell commands, no delegation; only `list_bots`, `get_bot_config` and `publish_library_item` among the bot tools). `supervised` runs in Agent mode with approvals forced on (`supervised` access) whatever the bot's access mode. `autopilot` runs in Autopilot mode with the bot's access mode; a routine whose skill has `requires_approval` is downgraded to `supervised`.
4. **Webhook security**: Incoming `POST /v1/webhooks/routines/{rid}` requires `Authorization: Bearer <secret>` verified with constant-time SHA-256 comparison (`webhook_secret_sha`). An unknown routine id answers with the same `401` and body as a wrong secret, so ids cannot be probed. Webhook payloads are wrapped in an untrusted-data envelope.
5. **Rate limits**: Minimum cron interval is 5 minutes. Default hourly caps: 60 runs/hour per routine, 200 runs/hour across all routines; excess runs record `skipped_rate_limit`.
6. **Remote access**: Paired phones (`apps/web`) may read bots/threads/routines/library/handoffs/computer status, send messages, stop turns, toggle routine `enabled`, trigger `test`, pin Library items, and answer single approvals. Creating/deleting bots, editing routine instructions/schedules, rotating webhooks, and mutating computer workspace remain computer-only (`ClassDeny`).
7. **Per-bot access mode**: `access_mode` (`supervised` = Ask before edits, `accept_edits`, `full` = Bypass permissions) replaces the `__bots__` project's access for every approval of that bot's turns (`SessionAccessPolicy`). A turn another bot started is capped at the caller's effective access.
8. **Read-only modes**: in Ask and Plan turns every bot tool except `list_bots` and `get_bot_config` is refused in the tool gate (`SessionToolPolicy`, fail closed for new tools); `delegate_to_bot` and `message_bot` also refuse a read-only caller directly.
9. **Bot-to-bot loops**: every peer envelope carries `Peer hop: N/3`; a chain of more than 3 bot-to-bot messages (message, delegation, or handoff completion) is refused (`ErrPeerHopLimit`), and a bot may send at most 30 peer messages an hour.
10. **Global switch and concurrency**: `settings.enabled=false` refuses every new bot turn (bots API and the plain session API alike, `session_refused`) and stops all routines; a disabled bot refuses messages the same way. `max_concurrent` (1–8) is the `__bots__` project's running-sessions cap; bots past it wait in their queue (`waiting_for: "slot"`).

## JSON Shapes

### `Bot`

```json
{
  "id": "bot_...",
  "slug": "octo-bot",
  "name": "Octo Bot",
  "role": "spoke",
  "charter": "Maintains ndolinschi/Octo PRs, QA reports, and release checklists.",
  "avatar_icon": "sparkles",
  "avatar_color": "violet",
  "pinned": true,
  "hidden": false,
  "enabled": true,
  "model": "",
  "access_mode": "supervised",
  "unattended_policy": "draft_only",
  "session_id": "ses_...",
  "host_project_id": "__bots__",
  "linked_projects": ["prj_..."],
  "state": "idle",
  "last_message": "QA pass complete — report saved to Library.",
  "last_activity_at": "2026-11-30T10:12:00Z",
  "pending_approvals": 0,
  "pending_inputs": 0,
  "needs_you": false,
  "routine_count": 2,
  "active_routine_count": 1,
  "library_count": 7,
  "suggested_actions": [
    { "id": "create-routine", "label": "Create a routine", "prompt": "Set up a routine to " }
  ],
  "created_at": "2026-11-28T09:00:00Z",
  "updated_at": "2026-11-30T10:12:00Z"
}
```

- `role`: `"hub"` | `"spoke"` (at most one active hub at a time; promoting a bot to `"hub"` demotes the previous hub to `"spoke"`).
- `avatar_icon`: `"<style>:<seed>"` where `style` is `"grok"` | `"bottts-neutral"` | `"shapes"` | `"glass"` | `"thumbs"` and `seed` is 1–48 `[A-Za-z0-9_-]` characters; shape/legacy icon names (`"orb"`, `"blob"`, `"splat"`, `"rect"`, `"pebble"`, `"diamond"`, `"clover"`, `"hex"`, `"circle"`, `"squircle"`, `"capsule"`, `"triangle"`, `"cloud"`, `"droplet"`, `"bot"`, `"sparkles"`, `"terminal"`, `"globe"`, `"shield"`, `"mail"`, `"radar"`, `"cpu"`, `"code"`, `"book"`) remain valid.
- `avatar_color`: `"ivory"` | `"accent"` | `"violet"` | `"emerald"` | `"amber"` | `"rose"` | `"cyan"` | `"slate"` | `"orange"` | `"pink"`.
- `access_mode`: `"supervised"` | `"accept_edits"` | `"full"`.
- `unattended_policy`: `"draft_only"` | `"supervised"` | `"autopilot"`.
- `state`: `"idle"` | `"working"` | `"waiting"` | `"queued"` | `"failed"` | `"stopped"`.

### `BotsSettings`

```json
{
  "enabled": true,
  "hub_bot_id": "bot_...",
  "delegation_enabled": true,
  "max_concurrent": 4,
  "timezone": "UTC",
  "default_unattended_policy": "draft_only",
  "hourly_routine_limit": 200,
  "per_routine_hourly_limit": 60
}
```

### `BotRoutine` & `BotRoutineRun`

```json
{
  "id": "rtn_...",
  "bot_id": "bot_...",
  "name": "Weekday release watch",
  "instruction": "Check open PRs and post a concise morning brief. Never merge without approval.",
  "skill_id": "skl_...",
  "trigger_kind": "cron",
  "cron_expr": "0 10 * * 1-5",
  "timezone": "UTC",
  "schedule_summary": "Weekdays around 10:00 AM",
  "has_webhook_secret": false,
  "webhook_url": "/v1/webhooks/routines/rtn_...",
  "event_filter": {},
  "notify_on": "changes_only",
  "enabled": true,
  "last_run_at": "2026-11-30T10:00:00Z",
  "next_run_at": "2026-12-01T10:00:00Z",
  "last_status": "succeeded",
  "created_at": "2026-11-28T09:15:00Z",
  "updated_at": "2026-11-30T10:00:08Z"
}
```

### `BotHandoff`

```json
{
  "id": "hnd_...",
  "from_bot_id": "bot_hub",
  "from_bot_name": "Octo Hub",
  "to_bot_id": "bot_octo",
  "to_bot_name": "Octo Bot",
  "title": "Run QA pass 6 on PR #61",
  "brief": "Verify provider settings layout and save QA_PASS6.md.",
  "artifact_paths": ["/workspace/shared/pr61-notes.md"],
  "acceptance_criteria": "Markdown report in Library with screenshots.",
  "status": "completed",
  "request_message_id": 42,
  "response_message_id": 57,
  "result_summary": "QA pass 6 completed with 0 regressions; saved QA_PASS6.md.",
  "created_at": "2026-11-30T09:40:00Z",
  "updated_at": "2026-11-30T09:44:12Z"
}
```

### `BotLibraryItem`

```json
{
  "id": "lib_...",
  "bot_id": "bot_...",
  "kind": "file",
  "title": "QA_PASS6.md",
  "path_or_url": "bots/octo-bot/QA_PASS6.md",
  "mime_type": "text/markdown",
  "size_bytes": 4820,
  "message_id": 57,
  "pinned": false,
  "created_at": "2026-11-30T09:44:10Z"
}
```

### `BotComputerStatus`

```json
{
  "backend_kind": "local_workspace",
  "state": "idle",
  "workspace_path": "/home/user/.local/share/com.ndolinschi.octo.desktop/harness/bots/workspace",
  "host_project_id": "__bots__",
  "active_bots": [],
  "active_procs": 0,
  "disk_used_bytes": 1249280,
  "last_active_at": "2026-11-30T10:12:00Z"
}
```

## HTTP & SSE Routes

All routes under `/v1/bots` and `/v1/bot-skills` require the bridge API token (or a paired device token where allowed). Errors follow `{"error": {"code", "message", ...}}`.

| Method | Path | Body / Query → Response |
| --- | --- | --- |
| `GET` | `/v1/bots` | `200 { bots, settings, computer, templates, host_project_id }` |
| `POST` | `/v1/bots/bootstrap` | `200 { bots, settings, computer, host_project_id }` (idempotently creates default Hub Bot if none exists) |
| `PATCH` | `/v1/bots/settings` | Partial `BotsSettings` → `200 { settings }` |
| `POST` | `/v1/bots` | `{ name, slug?, role?, charter?, template_id?, avatar_icon?, avatar_color?, pinned?, model?, access_mode?, unattended_policy?, linked_projects? }` → `201 { bot }` |
| `GET` | `/v1/bots/{id}` | `200 { bot, routines, handoffs, library_recent }` |
| `PATCH` | `/v1/bots/{id}` | Partial bot fields → `200 { bot }` |
| `DELETE` | `/v1/bots/{id}` | `204` (`409 bot_running` if active turn; deleting Hub auto-promotes or clears `hub_bot_id`) |
| `GET` | `/v1/bots/{id}/thread` | `200 { bot, host_project_id, session_id, messages, compactions, handoffs, routine_runs, approvals, inputs }` |
| `POST` | `/v1/bots/{id}/messages` | `{ text, mode?, attachments? }` → `202 { message?, queued?, waiting_for? }` |
| `POST` | `/v1/bots/{id}/stop` | `200 { bot }` |
| `GET` | `/v1/bots/{id}/routines` | `200 { routines }` |
| `POST` | `/v1/bots/{id}/routines` | `{ name, instruction, skill_id?, trigger_kind, cron_expr?, timezone?, schedule_summary?, event_filter?, notify_on?, enabled? }` → `201 { routine, webhook_secret? }` |
| `PATCH` | `/v1/bots/{id}/routines/{rid}` | Partial routine fields → `200 { routine }` |
| `DELETE` | `/v1/bots/{id}/routines/{rid}` | `204` |
| `POST` | `/v1/bots/{id}/routines/{rid}/test` | `202 { run }` |
| `POST` | `/v1/bots/{id}/routines/{rid}/rotate-webhook` | `200 { routine, webhook_secret }` |
| `GET` | `/v1/bots/{id}/routines/{rid}/runs` | `200 { runs }` (newest 20) |
| `GET` | `/v1/bots/{id}/library?kind=&pinned=&q=` | `200 { items }` |
| `POST` | `/v1/bots/{id}/library` | `{ kind, title, path_or_url, mime_type?, size_bytes?, message_id? }` → `201 { item }` |
| `PATCH` | `/v1/bots/{id}/library/{lid}` | `{ pinned?, title? }` → `200 { item }` |
| `DELETE` | `/v1/bots/{id}/library/{lid}` | `204` |
| `GET` | `/v1/bots/{id}/handoffs` | `200 { handoffs }` |
| `GET` | `/v1/bot-skills` | `200 { skills }` |
| `POST` | `/v1/bot-skills` | `{ name, slug?, description, scope?, instructions_md, requires_approval? }` → `201 { skill }` |
| `PATCH` | `/v1/bot-skills/{sid}` | Partial skill fields → `200 { skill }` |
| `DELETE` | `/v1/bot-skills/{sid}` | `204` |
| `GET` | `/v1/bots/computer` | `200 { computer }` |
| `POST` | `/v1/bots/computer/wake` | `200 { computer }` |
| `POST` | `/v1/bots/computer/reset-temp` | `200 { computer }` |
| `GET` | `/v1/bots/events` | SSE stream (`bot.updated`, `bot.deleted`, `routine.updated`, `routine.run`, `handoff.updated`, `library.updated`, `computer.status`, `settings.updated`) |
| `POST` | `/v1/webhooks/routines/{rid}` | Bearer token auth; optional JSON body → `202 { run }` |

## Hub-and-Spoke Orchestrator & MCP Tools

Exposed only when a session belongs to `__bots__`:

- `list_bots {}` — lists enabled bots (`id`, `slug`, `name`, `role`, `charter`, `state`).
- `delegate_to_bot { to_bot, title, brief, artifact_paths?, acceptance_criteria? }` — delegates work to a Spoke/Hub bot, records a `BotHandoff`, writes `shared/handoffs/<id>.md`, and starts a turn on the target bot's session.
- `message_bot { to_bot, text }` — sends a lightweight async brief to another bot.
- `bot_handoff_complete { handoff_id, summary, artifact_paths? }` — marks a received handoff complete and posts a result summary back to the sending bot.
- `create_routine { name, instruction, trigger_kind, cron_expr?, timezone?, schedule_summary?, event_filter?, notify_on? }` — lets the user create routines conversationally.

### Event routines

An event routine's `event_filter` must name a supported `event_type`; other keys match event attributes exactly (`"*"` = any non-empty value). A bot's own events never start its own routines.

| `event_type` | Raised when | Attributes |
| --- | --- | --- |
| `bot.turn_finished` | a bot's turn finishes | `bot` (slug), `bot_id` |
| `handoff.created` | `delegate_to_bot` creates a handoff | `from_bot`, `to_bot` (slugs), `handoff_id` |
| `handoff.completed` | `bot_handoff_complete` closes one | `from_bot`, `to_bot` (slugs), `handoff_id` |

Routine timezones default to the machine's local timezone (`$TZ`, then `/etc/localtime`), not UTC.
- `save_skill { name, description, instructions_md, scope?, requires_approval? }` — saves a reusable workflow playbook.
- `publish_library_item { kind, title, path_or_url, mime_type? }` — registers a file, media asset, page, or link in the bot's Library.
