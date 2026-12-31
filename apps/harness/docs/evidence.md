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

## Chain across rotation

When `evidence.jsonl` rotates, the next line keeps chaining from the last hash
of the rotated file (not `sha256:genesis`). `GET /v1/evidence/verify` walks every
`evidence.jsonl.N` segment in order and checks cross-file `prevHash` links,
flags missing rotation numbers, and compares `{data-dir}/evidence.head` (atomic
`hash` + `seq` sidecar) to the log tail.

**Limits:** truncating the newest active file without updating `evidence.head`
may not be detectable if the head sidecar is removed too; tail-only deletion on
an empty active file after restart cannot be distinguished from a clean start
without an external anchor. String fields are redacted with `diag.Scrub` (plus
shell-word split and sensitive-flag handling) before write; append failures
increment a counter exposed on verify and are logged via `slog`.