# Local evidence log

The harness appends tamper-evident audit records to `{data-dir}/evidence.jsonl`
(loopback-only reads via `GET /v1/evidence` and `GET /v1/evidence/verify`). Each
line is JSON with UTC ISO-8601 timestamps, session/project ids, agent id,
action, redacted command argv, cwd, paths, decision, reason, rule id, `prevHash`,
and `hash` (SHA-256 chain). Files are mode `0600` and rotate by size (10 MiB
default).

## Schema (one JSON object per line)

| Field | Meaning |
| --- | --- |
| `timestamp` | UTC `YYYY-MM-DDTHH:MM:SSZ` |
| `projectId`, `sessionId`, `actor` | Correlation ids |
| `action` | `privileged_command`, `boundary_check`, or `approval_decision` |
| `commandArgv` | Shell argv (redacted, truncated; never env) |
| `cwd`, `paths` | Workspace and paths under check |
| `decision` | `allowed` or `denied` |
| `reason`, `ruleId` | Human text and stable rule id |
| `prevHash`, `hash` | Chain links (`sha256:…`; genesis `sha256:genesis`) |

## Privileged operations

A shell command is **privileged** when it is not on the harness read-only
allow-list (`orchestrator.ReadOnlyCommand`), or it uses elevation (`sudo`,
`su`, `doas`, `pkexec`). Writes, network fetches, and ACP permissions that
require a card are recorded as `approval_decision` (and as `privileged_command`
when a shell command is involved).

## Hooked enforcement points

- `tools/local.Resolve` / `ResolveWritable` — workspace boundary denials (`boundary_check`)
- `orchestrator.runtimeToolInvoker` — tool pipeline blocks (`privileged_command` / `boundary_check`)
- `orchestrator.runtime.ask` — approval outcomes (`approval_decision`)
- `orchestrator.guardTools` — privileged bash allowed after approval

The in-memory blocked-tool ring (`GET /v1/tool-guard/blocked`, SSE
`harness.tool.blocked`) is unchanged; this log is the durable audit trail.