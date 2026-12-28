# Working with an agent

Under the message box of a session are three chips: the **mode**, the **permission level** and the **model** (which names the
agent and its model, never an id). A chip that is too narrow loses its label first; its tooltip keeps the name.

## Modes: Ask before edits, Accept edits, Plan, Bypass permissions

The mode pill in the composer controls what the agent may do for the current session (persisted per session). Press **Shift+Tab** in the box to cycle safe modes (**Ask before edits** → **Accept edits** → **Plan**), pick a mode from the menu, or use `/mode`.

![Composer mode picker showing built-in modes, native ACP agent modes, and custom modes](./assets/modes/01-mode-picker.png)

| Mode | What the agent can do |
| --- | --- |
| **Ask before edits** (the default) | Read and search freely; asks before edits, writes, and shell commands |
| **Accept edits** | Auto-approves edits and writes inside project folders; still asks before shell commands and network fetches |
| **Plan** | Read-only investigation; the answer is saved as a **plan** card with **Approve, ask before edits** and **Approve, accept edits** actions to switch modes and carry out the plan (the filled one matches the project's access setting) |
| **Bypass permissions** | Auto-approves all actions in the session; never the default, skipped by **Shift+Tab**, and requires an explicit confirmation dialog (unavailable from paired remote devices) |
| **Custom modes** | Modes configured in **Settings → Modes** or installed via plugins (`modes[]` in `plugin.json`) with custom instructions and `toolPolicy` allow/ask/deny rules per `toolKind` and path glob |

The mode picker says **Enforced by Octo** once, under the heading it applies to, and marks the exceptions **Native**; when every built-in mode is the agent's own it says **Enforced by the agent** once instead. A native mode is synced directly with an external ACP agent's own mode via `session/set_mode` and `current_mode_update`. Enforced by Octo means enforced by Octo's normalized tool-call pipeline, used for the built-in loop, custom modes, and ACP agents without matching native modes (ACP native mode sync was verified with the scripted agent).

## Permission levels: Ask before edits, Accept edits, Bypass permissions

The level belongs to the project (Project settings, or the chip) and applies from the next request, also inside a turn that is
running. **New projects start at Ask before edits**. When the project is on **Bypass permissions** and the session has no mode of
its own, the mode chip shows **Bypass permissions** (the project default).

| Level | Edits and writes | Commands and other actions |
| --- | --- | --- |
| **Ask before edits** | Ask | Ask |
| **Accept edits** | Allowed without asking (edit, write, delete, move) | Ask: shell commands, network fetches, other agent actions |
| **Bypass permissions** | Allowed | Allowed |

Reading never asks. Helper agents ask at any depth, and only the agent that asked waits. Whatever the level, an agent is **not
sandboxed**: a command it runs has your rights on your computer. "Bypass permissions" means you trust the agent and the folder.

## The approval card

A session is listed under "Needs you" in the sidebar and on Home while an approval, a question or a plan waits for you, or
after a failed request. The status bar shows the same number. A plan stops counting when you approve it or send another message.

When an approval waits, a card appears above the message box and the session is marked "needs you" in the sidebar. It shows
what is asked (the file and a diff, the command, the host) and the actions **Allow once**, a **scope** button, **Always** and
**Deny**. The caption line opens the details; an edit opens straight on its diff.

| Action | What it covers |
| --- | --- |
| **Allow once** | This one request |
| **Scope button**: "Allow edits for this request", "Allow `echo` commands for this request", "Allow fetches from example.com for this request", "Allow commands for this request" | The same kind of request from the same agent for the rest of this request (the turn). For commands it is the same **program** (first word), and only for a **simple command**: no `;`, `&`, `|`, redirection, `$` or backtick expansion, subshell, line break or leading `VAR=`. A compound command such as `ls; curl … \| sh` never gets this button and is never remembered |
| **Always** | Saves a rule for this project and allows the request. For commands the rule is the first words (two for programs with subcommands, such as `git status` or `pnpm test`; the whole command for launchers such as `npx`, `go run` or `bash -c`); for files the exact path; for fetches the host. A compound command cannot be saved. Remove rules under Project settings → **Always allowed**; a removed rule stops applying at once |
| **Deny** | Refuses it. A note is sent only with a denial: while it has text, the filled button is **Deny with note**, and **Enter** on the card presses it too (**A** still allows, **D** denies). A note you add reaches the agent ("Denied by the user: …"). An external agent's own permission request offers no note: it only learns it was refused |
| **Allow all until this request ends** (on a group such as "3 approvals", with the agents' names) | Allows every waiting request and every further request of this turn, from any agent and of any kind |
| **Deny all** (on the same group) | Refuses the waiting requests; later ones still ask |

Cancelling a turn denies what is pending. A request nobody answers for 30 minutes is denied (`HARNESS_APPROVAL_TIMEOUT`).
Waiting cards survive a window reload but not a restart of Octo. A request to remember something (when automatic memory is off)
shows its own card.

**Verification.** The scopes and rules were tested with the built-in loop and a scripted agent. An external agent asking for
permission in "Ask before edits" was never run for real; the scope wording for such an agent ("Allow commands for this request")
comes from the agent's own kind of request.

## Queue, stop, steer

- **Send** with Enter; **Shift+Enter** is a new line. While a turn runs, a message you send is **queued** (first in, first out,
  up to 20 per session) and shown above the box. **Ctrl/Cmd+Enter** queues on purpose.
- **Esc** stops the current reply. A stopped or failed turn **pauses** a non-empty queue; the queue row offers **Resume**, **Send
  now**, edit, remove and **Clear**. Stopping never drops a queued message.
- **Send now** on a queued message with the built-in loop **steers**: the message is added at the turn's next tool boundary
  without cancelling the turn. With an external agent steering is not possible; Octo then stops the turn and runs your message
  first.
- A reply you stop keeps what the agent had already written, marked as stopped.

## Rewind

Under a reply, **Restore to here** (or `/rewind`) undoes that request and every later one. First you see a preview of exactly
which files come back or are deleted. If any of them changed outside Octo since the agent last wrote them, **nothing** is
changed and the preview lists the conflicts. When it runs, the later messages and helper agents are hidden (they stay on disk but
are no longer shown, sent to a model, searched or exported), the recorded file changes are undone, and spend stays counted. An
external agent's own session cannot be cut, so the next request starts a new session with a recap. Content older than 30
days, or too large to keep, cannot be restored.

## Other things in the box

- `/` lists Octo's commands (`/mode`, `/model`, `/memory`, `/settings`, `/help`, `/new`, `/clear`, `/context`, `/compact`, `/rewind`) and the
  commands the agent advertises. `@` mentions a file; the "+" menu attaches a file or mentions one.
- **Images** can be pasted or dropped. An agent that does not accept images says so before sending and keeps your text
  **(which agents accept images: not verified with any real agent)**.
- The **context ring** and `/context` show what fills the model's window, itemised; **Compact now** shortens the history and says
  what it saved.
- **Budget.** A project can have a spend limit (Project settings). When it is reached, the turn ends with "This project's budget is
  used up" and nothing more is sent. Subscription agents report an estimate that is never counted as spend.
