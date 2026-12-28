# Remote access from a phone or iPad

Remote access lets a paired phone or iPad open Octo's interface, see your projects, answer approvals and send messages
while the agents keep working on your computer. It is **off after every start** and you turn it on on purpose. There are two
ways to reach the computer, each with its own switch in Settings → Remote access: a Cloudflare tunnel (from anywhere) and
**Local Wi-Fi access** (same network, no Cloudflare).

**Verification.** Built and tested with a fake tunnel program and in a Chromium browser. A real `cloudflared` tunnel, a real
phone or iPad and Safari were never tried.

## How the tunnel works

When you turn on **Remote access**, Octo opens a second listener on your computer (loopback only) and runs Cloudflare's `cloudflared` program,
which makes a **quick tunnel**: a random address like `https://some-words.trycloudflare.com` that changes every time you turn it
on. Only that second listener is reachable through the tunnel. Octo's main service port never is, and a request that uses the
computer's own token is refused there.

Because the tunnel is Cloudflare's service, your phone's traffic passes through Cloudflare's network on its way to your
computer. Do not turn it on for work you may not send through a third party; use Local Wi-Fi access instead.

## Setting it up over the internet

1. Install `cloudflared`. Octo never downloads it. Octo shows the install line when it is missing (`brew install cloudflared` on
   macOS, `winget install --id Cloudflare.cloudflared` on Windows, Cloudflare's signed apt repository on Linux).
2. The phone needs Octo's web app. A build installed with `pnpm install:app` carries it and Octo serves it with no setup. If you
   set `HARNESS_REMOTE_WEB_DIR` in the harness's `harness.env` (in the [data folder](privacy-and-data.md#where-your-data-lives)),
   Octo serves that folder instead. Without a web app the phone sees a short "not installed" page; Settings → Remote access says
   so ("The phone's web app is not installed with this Octo") and `harness doctor` gives the reason.
3. **Settings → Remote access → turn on.** The first time you must read and confirm a warning.
4. **Pair.** Under **Add a device**, choose **Show code**: Octo shows a QR code and a code like `ABCD-EFGH`. In a browser, open the
   address and type the code (the QR code is for the native iPad and iPhone app). The code is valid for 5 minutes and works once.
5. **Allow** the phone on the computer (Settings → Remote access lists it as waiting). A phone you do not allow within 5 minutes is dropped. Until then it can do nothing.

A wrong code is slowed down per source (after 5 wrong tries the wait grows from 30 seconds to 15 minutes), and many wrong tries
from everywhere lock the code until you make a new one.

## From an iPad

1. On the computer, turn on **Local Wi-Fi access** (Settings → Remote access). It needs no `cloudflared`. The iPad must be on the
   same Wi-Fi or Tailscale network. Octo shows the Wi-Fi address.
2. Under **Add a device**, choose **Show code**. In Safari on the iPad, open the Wi-Fi address and type the code; or scan the QR
   code with the native app.
3. **Allow** the iPad on the computer.
4. Optional: in the device's row, turn on **Full workspace (LAN)** to edit files, use the terminal and the rest of the last
   column below. Leave it off for a device you do not fully trust.
   In the browser, at most four terminals and language servers can be open at once; close a terminal tab to open another.

Away from that network, use the tunnel above. Over the tunnel the iPad has no Full workspace, even with the switch on. The
native app tries the Wi-Fi address first and falls back to the tunnel.

The **native app** has no TestFlight or ready-made build. You build it yourself on a Mac with Xcode 16 or newer, Rust and your own
Apple signing team: see [`apps/ios/README.md`](../../apps/ios/README.md).

## What a paired device can do

| | Tunnel, or Wi-Fi without Full workspace | Wi-Fi with Full workspace (LAN) |
| --- | --- | --- |
| Read projects, conversations, usage, sessions, search and the **contents of your project files** (not files that hold secrets, such as `.env` or private keys: not through the file, change, review diff, search or approval views; you can still answer a request to write one, without seeing its lines) | Yes | Yes |
| Send messages, attach files, ask side questions, edit the queue, start and message sessions, change the mode (**Bypass permissions** and **Autopilot** can be turned on only on the computer) | Yes | Yes |
| Answer a form, approve a plan, stop a running turn | Yes | Yes |
| Answer an approval | **Allow or Deny, one request at a time** | Also **Always**, "for this request" and "Allow all until this request ends" |
| Edit, create, rename and delete files; revert changes | No | Yes |
| Terminal, processes, project commands and runs, code completion and language servers | No | Yes |
| Rewind, compact, `/clear`, rename or delete one session, switch branches, worktrees | No | Yes |
| Edit memory and notes, run and post reviews | No | Yes |
| Change settings, keys, secrets, plugins or remote access; create, change or delete projects; pick folders; run diagnostics | No | No |
| The Browser tab, delete approval rules, delete all sessions, import sessions | No | No |

Full workspace applies only to a device that reaches the computer from a private or Tailscale address. Over the tunnel Octo
refuses a standing answer (`remote_decision_forbidden`), and the device does not offer it.

Agent accounts ([First run](first-run.md#more-than-one-account-of-an-agent)) are also computer-only: a phone cannot add, rename or remove an account, log one in, or switch to another when a limit is reached.

What a device may do beyond reading can be narrowed: each device has a **Read-only** switch in Settings → Remote access (it also
turns Full workspace off), and `HARNESS_REMOTE_ALLOW` (default `send,answer,stop`) limits sending, answering and stopping for
every device (`none` = none of the three).

## Ending access

- **Remove** one device (it loses access at once and can pair again), or **Remove all and turn off**.
- Turning off **Remote access** stops the tunnel; **Local Wi-Fi access** has its own switch.
- Both turn themselves off after 8 hours with no device request (`HARNESS_REMOTE_IDLE_OFF_HOURS`, `0` = never), and a device unused for 30
  days is removed (`HARNESS_REMOTE_DEVICE_IDLE_DAYS`).
- The tunnel address, and by default the Wi-Fi port, change on every start, so a browser must pair again after that.

A device's token is stored on the device (in the browser, or in the iOS Keychain); your computer keeps only a hash of it.
