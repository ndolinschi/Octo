# Bots

Bots are persistent, always-on AI teammates that run inside Octo on your computer. Unlike a one-off project session that ends when a task finishes, each bot keeps its own long-running conversation thread, scheduled or webhook-triggered **routines**, a **Library** of files and screenshots it produces, and access to a shared **Bot's computer** workspace.

**Verification.** Tested with Go unit/integration tests, `@octo/agent-client` and `@octo/ui` tests, demo data, and Playwright Chromium on Linux (dark/light themes and desktop/phone widths). Live unattended routines against real external webhooks, real third-party agent CLIs, and macOS Tauri installs have not been verified yet.

## Hub-and-Spoke teammates

Octo organizes bots as a **Hub-and-Spoke** roster:

- **Hub bot (at most one active):** Your primary coordinator. It summarizes daily status, answers workspace-wide questions, and delegates specialized work to spoke bots. Promoting another bot to Hub automatically demotes the previous Hub to Spoke.
- **Spoke bots:** Focused teammates with specific charters—for example, a PR & QA maintainer, a Release Watch monitor, or a Computer Admin.

Bots delegate work to each other through structured **handoffs** (`title`, `brief`, `artifact_paths`, and `acceptance_criteria`). Handoff cards appear directly in both bots' threads so you can follow what was asked and what came back.

## Setting up Bots

1. Open **Settings → Bots** (`#/settings/bots`), or click the **+** button in the sidebar's **Bots** section.
2. Turn **Bots** on (if disabled) and create your first Hub bot—Octo can bootstrap a default Hub or create any bot from a starter template (*Workspace Hub*, *PR & QA Maintainer*, *Release Watch*, *Computer Admin*).
3. Configure each bot's **Name**, **Role** (`Hub` or `Spoke`), **Charter**, **Avatar**, **Model**, **Access mode** (`Ask before edits` / `Accept edits` / `Bypass permissions`), **Unattended policy** (`Draft only` / `Ask before edits` / `Autopilot`), and **Linked projects**.
4. In **Settings → Bots**, you can also manage reusable **Bot skills** (shared playbooks), toggle Hub-and-Spoke delegation, adjust concurrency and hourly routine rate limits, and inspect the **Shared Computer** workspace.

## Sidebar and Bots Workspace

- **Sidebar (`Bots` section):** Lists the Hub bot first, followed by pinned spokes and remaining spokes sorted by recent activity (collapsed to 3 rows by default with a **Show more** toggle). Badges show when a bot is working, failed, or waiting for your approval.
- **Bots Workspace (`#/bots/<id>`):** Opens an adaptive three-pane layout:
  1. **Bots rail (left):** Pinned Hub card and your spoke list, with a quick button to create a new spoke bot. Collapses into a drawer on narrow screens.
  2. **Bot thread (center):** Persistent conversation with streaming messages, handoff cards, routine run badges, inline approval cards and input forms, and a composer.
  3. **Bot inspector (right):** Toggleable panel with two tabs—**Details** and **Library**.

## Details tab: Routines, Computer, and Handoffs

The **Details** tab in the right-side inspector gives you quick controls for the active bot:

- **Suggested actions:** One-click starter prompts tailored to the bot.
- **Routines:** Enable/pause switches and a **+** button to create new scheduled (`cron`), `webhook`, or `event` routines (or ask the bot in chat to create one). Clicking a routine row opens the **Routine detail sheet**, where you can:
  - Inspect or edit the schedule, instruction, and notification preference (`Always` or `Only on changes`).
  - Copy the webhook endpoint (`/v1/webhooks/routines/<id>`) and rotate its Bearer secret (shown once on creation/rotation).
  - Run a **Test** immediately and review the last 20 run history entries (including any `skipped_rate_limit` events).
- **Bot's computer:** Shows workspace state (`Idle`, `Waking up…`, `Active`, or `Error`) and path. Clicking the card opens the **Bot's computer** view to inspect active bots/processes, disk usage, workspace folders (`shared/` and `bots/<slug>/`), wake the workspace, or clear temporary files.
- **Handoffs & Links:** Lists linked Octo projects and recent handoffs (click a handoff to jump to the peer bot).

## Library and Media Lightbox

Switch the inspector to **Library** to browse artifacts saved by the bot:

- Filter by **All**, **Media**, **Files**, **Pages**, or **Pinned**.
- Items are grouped by recency (*Today*, *Yesterday*, *This week*, *Earlier*).
- Click a Markdown or HTML item to preview it in a reading dialog (with copyable path, Pin/Unpin, and Delete).
- Click a screenshot or image item to open the full-screen **Media Lightbox**.

## Safety and guardrails

- **Access mode:** A bot's Permissions (`Ask before edits` / `Accept edits` / `Bypass permissions`) decide which of its actions wait for your approval.
- **Unattended routine policy:** Scheduled, webhook, and event runs default to `draft_only`, which runs read-only: the bot can look things up, reply with a draft, and publish it to its Library, but cannot change files, run writing commands, or hand work to other bots. `Ask before edits` (supervised) runs make every write and command wait for your approval. `Autopilot` runs on the bot's own Permissions.
- **Ask and Plan modes:** In these read-only modes a bot cannot change its own settings, create routines or skills, or message or delegate to other bots.
- **Bot-to-bot loops:** A chain of bots messaging each other stops after 3 hops, and each bot can send at most 30 messages to other bots an hour.
- **Bots on / Max concurrent bots:** In Settings → Bots, turning **Bots on** off stops all bots and routines; **Max concurrent bots** limits how many bots work at once, and the rest wait in their queue. A disabled bot does not take messages.
- **Event routines:** Choose what starts the routine (a bot finished a turn, a handoff was delegated, or a handoff was completed) and optionally which bot. A bot's own events never start its own routines.
- **Routine timezone:** New routines use your computer's timezone unless you pick another in Settings → Bots.
- **Rate limits:** Cron schedules have a 5-minute minimum interval. Default hourly caps are 60 runs/hour per routine and 200 runs/hour across all routines; bursts past the limit are recorded as `skipped_rate_limit`.
- **Webhook authentication:** Incoming webhook triggers require `Authorization: Bearer <secret>` verified in constant time against a stored SHA-256 hash. Payloads are wrapped as untrusted data.
- **One-way memory boundary:** Each bot can write memory only under its own `bots/<slug>/` folder or `shared/handoffs/`. Other bots' folders are read-only.
- **Handoff anti-escalation:** A peer handoff cannot instruct another bot to reveal secrets, alter approval policies, delete another bot's memory, or bypass approval cards.

## Bots from a paired phone (Remote access)

When [Remote access](remote-access.md) is on, a paired phone can read bots, threads, routines, Library items, handoffs, and computer status; send messages; stop a turn; toggle a routine on/off; trigger a test run; pin Library items; and answer single approval cards. Creating or deleting bots, editing routine instructions or schedules, rotating webhook secrets, and modifying the computer workspace stay computer-only.

## Where bot data lives

All bot metadata, skills, routines, run history, handoffs, and Library entries live in `{data-dir}/bots.sqlite` (mode `0600`). Bot conversations run inside a hidden internal project (`__bots__`, never shown in your regular Projects list), and the shared workspace lives in `{data-dir}/bots/workspace/` (mode `0700`). See [Privacy and data](privacy-and-data.md) for the location of `{data-dir}` on your system. Technical API and storage details are in [`apps/harness/docs/bots.md`](../../apps/harness/docs/bots.md).
