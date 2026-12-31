# Harness documentation

Product docs for the Go agent harness (`apps/harness/`). Operational notes and build commands stay in [`../README.md`](../README.md); monorepo map in [`../../../README.md`](../../../README.md).

| Doc | Contents |
| --- | --- |
| [architecture.md](./architecture.md) | Modules, project server, data flow, tools, CLI, Octo integration |
| [settings.md](./settings.md) | `GET`/`PUT /v1/settings`: the settings list (ids, kinds, apply mode), `harness.env` writing, router settings for the desktop shell, security rules |
| [providers.md](./providers.md) | `GET /v1/providers` (API, router, ACP agents: state, models, hints, suggested defaults), the `providers.updated` event, a project is never refused for an unready provider (`models_unavailable`), live API key, failed-turn retry |
| [v7.md](./v7.md) | Changes per turn and diffs (bash snapshots, limits), approvals (built-in and ACP), the message queue, forms and secrets: exact API, events, decisions |
| [review.md](./review.md) | Pull-request review (RV1): `gh` adapter, local-branch source, git worktrees, reading order, viewed marks, pending comments, submit: exact API, safety rules |
| [sessions.md](./sessions.md) | Project sessions: main and agent sessions, new / resume / stop / message, `session.*` events, schema 13 |
| [memory.md](./memory.md) | Orchestrator memory (M1 and M2): task records, memory files, FTS5 search (Russian inflections), recall, the post-turn digest, API and events |
| [acp-orchestrator.md](./acp-orchestrator.md) | Running a project's orchestrator as an ACP agent: config, sessions, harness tools over MCP, limits; Claude Code, Copilot and Grok setup; failure messages; `harness doctor`, `GET /v1/diagnostics`, the ACP wire trace |
| [remote-access.md](./remote-access.md) | Remote access for a paired phone: the `cloudflared` quick tunnel, the second listener and its allow-list, pairing and device tokens, long-poll events, `/v1/remote` routes, settings |
| [browser.md](./browser.md) | Browser tab and Design Mode (`browserproxy`): loopback reverse proxy, CSP/frame stripping, `inspector.js` injection and nonce guard, Remote access block, `octo-design` wire block |
| [commands.md](./commands.md) | Project commands, ad-hoc processes, interactive PTY terminals (`/terminals`), force-kill (`SIGKILL`), restart, and worker subprocess management (`/commands`, `/runs`, `/processes`) |
| [extensions.md](./extensions.md) | Runtime `.zip` plugins (`octo.plugin/v1`): archive & storage layout, permissions, JSON-RPC backend protocol, middleware hooks, event bus, and `/v1/extensions/*` API |
| [code-mode.md](./code-mode.md) | Code Mode (`run_code` sandboxed TypeScript/JavaScript tool for built-in loop and ACP MCP, generated `.d.ts`, plugin `tools[]` / `tool/call` RPC, resource caps) |
| [evidence.md](./evidence.md) | Local tamper-evident audit log (`evidence.jsonl`), hash chain, `GET /v1/evidence`, privileged/boundary hooks |
| [errors.md](./errors.md) | The error catalogue (`internal/usererr`): `message`, `hint`, `command`, `action`, `details`, every code |
| [parity.md](./parity.md) | Parity features B1-B7 (slash commands, `/clear`, images, side question, always-allow, modes, plans, rewind, steer): exact API |

System-wide: [`docs/ARCHITECTURE.md`](../../../docs/ARCHITECTURE.md) (parts, flows, module map, environment variables) and
[`docs/SYSTEM.md`](../../../docs/SYSTEM.md) (start-up, failure modes, API by area, data model, limits, diagnostics).

## Security

The **`bash`** local tool runs a real shell with the harness process user. It is **not** sandboxed. See [architecture.md](./architecture.md#local-tools) and the user README before pointing the harness at sensitive workspaces.
