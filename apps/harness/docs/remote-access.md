# Remote access (a paired phone through Cloudflare)

Code: `internal/remoteaccess` (wired in `cmd/harness/remote.go`), errors in `internal/usererr/catalogue_remote.go`.

Remote access is **off after every start**. When you turn it on in Settings, the harness opens a second listener on
loopback (`HARNESS_REMOTE_ADDR`, default a free port on `127.0.0.1`) and runs Cloudflare's
`cloudflared tunnel --no-autoupdate --url http://127.0.0.1:<that port>` (a *quick tunnel*: no account, a random
`https://<words>.trycloudflare.com` URL that changes on every start). Only that listener is reachable through the
tunnel; the main bridge port never is.

## What the tunnel listener serves

| Path | Who | What |
| --- | --- | --- |
| `GET /health` | anyone | `{ok, version}` |
| `POST /pair/claim` | anyone | `{code, name}` → `201 {device_id, name, token, status: "pending"}`; the token is never shown again |
| `GET /pair/me` | a device token (pending or active) | `{device_id, name, status, read_only, permissions}` |
| `/v1/**` | an **active** device token in `Authorization: Bearer` | the bridge API through the allow-list (`internal/remoteaccess/rules.go`) |
| `GET /v1/projects/{pid}/events/poll` | an active device | long-poll events (below) |
| any other `GET` | anyone | the web app from `HARNESS_REMOTE_WEB_DIR` (unknown paths without an extension get `index.html`), proxied to `HARNESS_REMOTE_WEB_PROXY` in development, else a short "not installed" page (503) |

- The local API token (`HARNESS_API_TOKEN`) is an unknown device token here: `401 device_not_paired`.
- `?token=` is refused (`401 query_token_refused`): tokens in URLs end up in logs.
- A path that is not canonical, or that hides `/` as `%2F`, is refused (400) or redirected to its canonical form.
- Every request arrives from `cloudflared` on `127.0.0.1`, so nothing here trusts the peer address. The MCP routes are not
  mounted, and the routes that check for loopback (settings, folder dialog) are refused by the allow-list.
- Headers on every answer: `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`,
  `Permissions-Policy`; API, pairing and poll answers `Cache-Control: no-store`; the web app's HTML carries the CSP
  (`remoteaccess.CSP`; `img-src` allows `https:` only for an image the person loads with "Load image"; the web build
  carries the same policy as a `<meta>`, without `frame-ancestors`, which the harness test `TestWebBuildCSPIsTheHeader` keeps equal), `/assets/*` is cached as immutable (pre-gzipped `/assets/*.js.gz` and `/assets/*.css.gz` bundles are served directly with `Content-Encoding: gzip`, `Vary: Accept-Encoding`, and exact JS/CSS `Content-Type` when `Accept-Encoding` accepts `gzip`, and transparently gunzipped when no raw file is present and the client does not accept gzip). **No CORS header at all**; a preflight gets 405.

### Allow-list for devices

First match wins, anything unmatched is denied (`403 remote_forbidden`). `TestEveryBridgeRouteIsClassified` reads the
bridge's route table and fails for a `/v1` route that no rule names, so a new route is classified on purpose.

| Class | Routes | Needs |
| --- | --- | --- |
| read | `GET` config, plugins, providers, usage, limits, sessions, search, projects and every `GET /v1/projects/{pid}/…` not denied below | an active device |
| send | `POST …/messages`, `…/attachments`, `…/side`, `…/side/stop`, `DELETE …/side`; queue edits, resume, send-now (project and session forms); `POST …/sessions`, `…/sessions/{sid}/messages\|resume\|default` | `send` and not read-only |
| answer | `POST …/approvals/{id}`, `…/inputs/{id}`, `…/plans/{id}/approve` | `answer` and not read-only |
| stop | `POST …/cancel`, `…/sessions/{sid}/stop` | `stop` and not read-only |
| workspace | file writes/dirs/renames/deletes (`PUT …/files/content`, `POST …/files/mkdir`, `POST …/files/rename`, `DELETE …/files`), PTY terminals, process/command run & stop, `lsp`, inline `complete`, change revert, rewind, compact, clear, facts/memory/notes writes, approval-rule deletes, session patch/delete, review writes, git branch switch & worktrees | **LAN only** (`TransportLAN` + private/LAN/Tailscale peer IP) AND `full_workspace: true` AND not read-only |
| deny | `GET/PUT /v1/settings`, diagnostics, `fs/*`, `remote/*`, `browser/*` (and browser-tab proxy), provider writes, project create/patch/delete, secrets, extension/bot writes, `/mcp` | never |

**Bypass permissions** (and any mode based on it) and **Autopilot** cannot be turned on by a device, on either transport: every route whose body names a mode (`mode`: messages, sessions, session patch, `PUT …/mode`, bot messages; `next_mode`: plan approval) answers `403 bypass_remote_denied` or `403 autopilot_remote_denied`. A session put in either mode on the computer still takes a device's messages. One check in `bridge.NewAPI` covers them; the computer's own requests are unchanged.

**Secret files** (`.env*` except the examples, private keys, certificates, credential files and directories; `bridge.SecretFile`): a device gets none of their content, on either transport. `GET …/files/content`, `GET …/changes/{cid}` and a review's `GET …/files/{path}` (diff and `?raw=`, also under a renamed file's new name) answer `403 remote_forbidden`; a content search leaves their lines out; an approval to write one comes without `detail.patch` (list, stream and long poll). The conversation itself (messages, tool output, export) is not filtered.

Over a public Cloudflare tunnel (`TransportTunnel`), an approval answer is for that one request only: `allow_always`, `allow_for_turn`, `allow_all_for_turn`, or an unreadable body returns `403 remote_decision_forbidden`. When connected directly on LAN with `full_workspace: true` (and `read_only: false`), all approval decisions including saved rules and ACP options are unlocked. A read-only device (`403 remote_read_only`) gets the read class only (even if `full_workspace` is true). `HARNESS_REMOTE_ALLOW` removes a class for every device.

### Local Wi-Fi / LAN listener (native iPadOS & LAN devices)

Beside the optional Cloudflare tunnel, Settings offers an independent **Local Wi-Fi access** switch (`POST /v1/remote/lan/enable`, no `cloudflared` needed):

- Binds `HARNESS_REMOTE_LAN_ADDR` (default `:0`, free ephemeral port on all interfaces) and discovers local LAN/Tailscale URLs.
- Optionally advertises `_octo._tcp` over Bonjour/mDNS (`HARNESS_REMOTE_MDNS`, default on: `dns-sd -R` on macOS, `avahi-publish-service` on Linux) with TXT keys `id=<host_id>` and `name=<host_name>`.
- Carries true streaming SSE (`GET /v1/projects/{pid}/events`, terminal PTY SSE, LSP SSE) with `Authorization: Bearer` headers; Cloudflare tunnels continue using `GET /v1/projects/{pid}/events/poll` because quick tunnels do not carry SSE.
- It is HTTP/1.1, where a browser allows six connections to a host: the web client (`apps/web/src/pollingEventSource.ts`) holds at most four terminal and language server streams and refuses the next with a message, so messages and approvals still get through.
- Assigns a stable persistent `host_id` (`host_<16 hex>`) stored in `{data-dir}/remote/devices.json` so mobile clients verify laptop identity on LAN reconnection.

## Pairing and devices

- `POST /v1/remote/pairing` (computer) works when **either** the tunnel **or** Local Wi-Fi access is on. It issues an 8-character Crockford base32 code (`ABCD-EFGH`, valid 5 minutes, single use) and returns:
  - `link`: `<primary url>/#pair=<code>`
  - `lan_link`: optional LAN `<lan url>/#pair=<code>`
  - `uri`: `octo://pair?code=<code>&id=<host_id>&name=<host_name>&lan=<lan_url>&tunnel=<tunnel_url>` for native iPad/iPhone QR scan.
- Claims are counted per source: Cloudflare's edge `Cf-Connecting-Ip` on `TransportTunnel`, and `r.RemoteAddr` on `TransportLAN` (never trusting `Cf-Connecting-Ip` headers over LAN). Wrong codes rate-limit and lock identically across both transports.
- A claimed device is **pending** (`403 device_pending`) until confirmed (`POST /v1/remote/devices/{id}/confirm`).
- `GET /pair/me` returns `{device_id, name, status, read_only, full_workspace, permissions, host_id, host_name, transport, tunnel_url?, lan_urls?}` where `"workspace"` is included in `permissions` only when serving on `TransportLAN` from a private/LAN peer with `full_workspace && !read_only`.

## Control routes (main bridge, local token)

All under `/v1/remote`, mounted behind the bridge's local token; every one is refused on remote listeners.

| Method | Path | Result |
| --- | --- | --- |
| GET | `/v1/remote` | `RemoteStatus` |
| POST | `/v1/remote/enable` | `{acknowledge?}` → starts Cloudflare tunnel listener (`409 remote_ack_required` first time without `acknowledge: true`) |
| POST | `/v1/remote/disable` | stops Cloudflare tunnel listener |
| POST | `/v1/remote/lan/enable` | `{acknowledge?}` → starts LAN listener & mDNS (`409 remote_ack_required` first time without `acknowledge: true`) |
| POST | `/v1/remote/lan/disable` | stops LAN listener & mDNS |
| POST | `/v1/remote/check` | looks for `cloudflared` again |
| POST / DELETE | `/v1/remote/pairing` | issue (`409 remote_off` unless tunnel or LAN is on) / withdraw the code |
| POST | `/v1/remote/devices/{id}/confirm` | allow a pending device |
| PATCH | `/v1/remote/devices/{id}` | `{read_only?: bool, full_workspace?: bool}` |
| DELETE | `/v1/remote/devices/{id}` | revoke (or deny a pending one) |
| POST | `/v1/remote/revoke-all` | remove every device and turn off both tunnel and LAN |

`RemoteStatus`: `host_id`, `host_name`, `state` (`off|starting|on|error`), `url`, `connected`, `error`, `listen`, `lan` (`{state, urls, port?, mdns, error?}`), `cloudflared`, `pairing {code, expires_at, link, lan_link?, uri?}`, `devices [{id, name, status, read_only, full_workspace, paired_at, last_seen, online}]`, `online`, `pending`, `acknowledged`, `permissions`, `idle_off_hours`, `web_app`.

Event: `remote.changed {state, online, pending}` on every project stream; refetch `GET /v1/remote`.

## Settings (environment or `harness.env`; not editable through the API)

| Variable | Default | Meaning |
| --- | --- | --- |
| `HARNESS_REMOTE_CLOUDFLARED` | `cloudflared` on PATH | the tunnel program |
| `HARNESS_REMOTE_ADDR` | `127.0.0.1:0` | the tunnel listener; loopback only |
| `HARNESS_REMOTE_LAN_ADDR` | `:0` | the local Wi-Fi listener address (port `0` picks a free port) |
| `HARNESS_REMOTE_MDNS` | `1` | advertise `_octo._tcp` over Bonjour/mDNS while the LAN listener is on (`0` disables) |
| `HARNESS_REMOTE_WEB_DIR` (`serve --remote-web-dir`) | none | the built web app (`apps/web/dist`) |
| `HARNESS_REMOTE_WEB_PROXY` | none | development: proxy the web app to a Vite dev server |
| `HARNESS_REMOTE_ALLOW` | `send,answer,stop` | base permissions granted to devices beyond reading |
| `HARNESS_REMOTE_DEVICE_IDLE_DAYS` | `30` | a device unused this long is removed |
| `HARNESS_REMOTE_IDLE_OFF_HOURS` | `8` | turn off after no device request this long (`0` = never) |

## Tests

`internal/remoteaccess/*_test.go` (`lan_test.go` for LAN/tunnel isolation and mDNS hooks; `testdata/fake-cloudflared`), `scripts/e2e-remote.sh`, and `scripts/e2e-remote-lan.sh` (curl against `harness serve` with mock model).

