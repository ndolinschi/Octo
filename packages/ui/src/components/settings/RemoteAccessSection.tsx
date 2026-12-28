import type { RemoteStatus } from "@octo/agent-client";
import { Check, Copy } from "lucide-react";
import { useState } from "react";
import { useCopy } from "../../lib/hooksMore";
import { Button } from "../primitives/Button";
import { Dialog } from "../primitives/Dialog";
import { Notice } from "../primitives/Notice";
import { Presence } from "../primitives/Presence";
import { SkeletonList } from "../primitives/Skeleton";
import { Switch } from "../primitives/Switch";
import { lanStateLine, RISK_TEXT, stateLine } from "../shared/remoteText";
import { useRemoteAccess } from "../shared/useRemoteAccess";
import { LoadErrorRow, SettingsGroup, SettingsRow } from "./parts";
import { DeviceRow, PairingPanel, PendingRow, useNow } from "./RemoteParts";

const POLL_MS = 2000;

/**
 * Settings → Remote access (spec 2026-11-14-remote-access-mobile-design.md, section 7): the tunnel switch, Local network
 * (Wi-Fi) listener without Cloudflare, "Add a device" (QR code with `octo://pair` + code), pending approvals, paired
 * devices with Read-only and LAN Full workspace switches, and removal controls.
 */
export function RemoteAccessSection() {
  const { load, busy, actionError, run, retry } = useRemoteAccess(POLL_MS);
  const [confirming, setConfirming] = useState<"tunnel" | "lan" | null>(null);
  const now = useNow(30_000);
  if (load.status === "unavailable")
    return (
      <SettingsGroup name="Remote access">
        <SettingsRow rowId="remote" title="Remote access" description="This window can't offer remote access." />
      </SettingsGroup>
    );
  if (load.status === "loading")
    return (
      <SettingsGroup name="Remote access">
        <SkeletonList count={1} size="lg" twoLine />
      </SettingsGroup>
    );
  if (load.status === "error")
    return (
      <SettingsGroup name="Remote access">
        <LoadErrorRow what="remote access" message={load.message} hint="Retry once Octo's local service is running." onRetry={retry} />
      </SettingsGroup>
    );
  const s = load.s;
  const on = s.state === "on" || s.state === "starting";
  const lanOn = s.lan?.state === "on" || s.lan?.state === "starting";
  const canPair = s.state === "on" || s.lan?.state === "on";
  const toggle = (next: boolean) => {
    if (!next) void run((a) => a.disable());
    else if (!s.acknowledged) setConfirming("tunnel");
    else void run((a) => a.enable());
  };
  const toggleLan = (next: boolean) => {
    if (!next) void run((a) => (a.disableLan ? a.disableLan() : a.status()));
    else if (!s.acknowledged) setConfirming("lan");
    else void run((a) => (a.enableLan ? a.enableLan() : a.status()));
  };
  const pending = s.devices.filter((d) => d.status === "pending");
  const active = s.devices.filter((d) => d.status === "active");
  return (
    <>
      {/* No caption: the page title says "Remote access", and so does the switch row. */}
      <SettingsGroup
        name="Remote access"
        footer="Connected devices can read projects and files, send messages, answer approvals and stop work. They can't change settings, keys, plugins or remote access."
      >
        <SettingsRow
          rowId="remote"
          title="Remote access"
          description={stateLine(s)}
          control={<Switch checked={on} onChange={toggle} label="Remote access" disabled={busy || s.state === "starting"} />}
        />
        <Problem s={s} busy={busy} onCheck={() => void run((a) => a.check())} onRetry={() => void run((a) => a.enable())} />
        {s.state === "on" && s.url && <AddressRow url={s.url} />}
        {actionError && (
          <div className="px-settings-inset py-2">
            <Notice tone="error">{actionError}</Notice>
          </div>
        )}
      </SettingsGroup>

      <SettingsGroup
        label="Local network (Wi-Fi)"
        footer="Works directly on the same Wi-Fi or Tailscale without Cloudflare. Only trusted devices toggled to Full workspace can edit files or open a terminal on LAN."
      >
        <SettingsRow
          rowId="remote-lan"
          title="Local Wi-Fi access"
          description={lanStateLine(s)}
          control={<Switch checked={lanOn} onChange={toggleLan} label="Local Wi-Fi access" disabled={busy || s.lan?.state === "starting"} />}
        />
        {s.lan?.state === "error" && s.lan.error && (
          <div className="px-settings-inset py-3">
            <Notice form="block" tone="error" title={s.lan.error.message}>
              {s.lan.error.hint}
              {s.lan.error.details && <pre className="mt-2 max-h-32 overflow-auto font-mono text-xs whitespace-pre-wrap text-fg-3">{s.lan.error.details}</pre>}
            </Notice>
          </div>
        )}
        {s.lan?.state === "on" &&
          s.lan.urls.map((u, i) => (
            <AddressRow key={u} rowId={`remote-lan-url-${String(i)}`} title={i === 0 ? "Wi-Fi address" : `Wi-Fi address ${String(i + 1)}`} url={u} />
          ))}
        {s.lan?.state === "on" && s.host_name && (
          <SettingsRow
            rowId="remote-lan-host"
            title="Bonjour name"
            description={<span className="font-mono text-fg-2">{s.host_id ? `${s.host_name} · ${s.host_id}` : s.host_name}</span>}
          />
        )}
      </SettingsGroup>

      {canPair && (
        <SettingsGroup label="Add a device">
          {pending.map((d) => (
            <PendingRow
              key={d.id}
              device={d}
              now={now}
              busy={busy}
              onAllow={() => void run((a) => a.confirmDevice(d.id))}
              onDeny={() => void run((a) => a.revokeDevice(d.id))}
            />
          ))}
          {s.pairing ? (
            <PairingPanel pairing={s.pairing} busy={busy} onNew={() => void run((a) => a.issueCode())} onCancel={() => void run((a) => a.cancelCode())} />
          ) : (
            <SettingsRow
              rowId="remote-add"
              title="Pairing code"
              description={
                s.web_app
                  ? "Shows a QR code and a code that work once, for five minutes."
                  : "Shows a QR code and pairing code for the Octo app (the web app is not installed with this Octo)."
              }
              control={
                <Button size="sm" onClick={() => void run((a) => a.issueCode())} disabled={busy}>
                  Show code
                </Button>
              }
            />
          )}
        </SettingsGroup>
      )}

      {s.devices.length > pending.length && (
        <SettingsGroup
          label="Devices"
          aside={
            <Button size="xs" variant="danger" className="-mr-2" onClick={() => void run((a) => a.revokeAll())} disabled={busy}>
              Remove all and turn off
            </Button>
          }
        >
          {active.map((d) => (
            <DeviceRow
              key={d.id}
              device={d}
              now={now}
              busy={busy}
              onReadOnly={(v) => void run((a) => a.setReadOnly(d.id, v))}
              onFullWorkspace={(v) => void run((a) => (a.setFullWorkspace ? a.setFullWorkspace(d.id, v) : a.status()))}
              onRevoke={() => void run((a) => a.revokeDevice(d.id))}
            />
          ))}
        </SettingsGroup>
      )}

      <Presence show={confirming !== null}>
        {confirming !== null && (
          <Dialog
            title="Turn on remote access?"
            description={RISK_TEXT}
            width="sm"
            onClose={() => setConfirming(null)}
            footer={
              <>
                <Button variant="quiet" onClick={() => setConfirming(null)}>
                  Cancel
                </Button>
                <Button
                  variant="primary"
                  onClick={() => {
                    const target = confirming;
                    setConfirming(null);
                    if (target === "lan") void run((a) => (a.enableLan ? a.enableLan(true) : a.status()));
                    else void run((a) => a.enable(true));
                  }}
                >
                  Turn on
                </Button>
              </>
            }
          >
            {null}
          </Dialog>
        )}
      </Presence>
    </>
  );
}

function AddressRow({ url, title = "Address", rowId = "remote-url" }: { url: string; title?: string; rowId?: string }) {
  const [copied, copy] = useCopy();
  return (
    <SettingsRow
      rowId={rowId}
      title={title}
      description={<span className="font-mono break-all text-fg-2">{url}</span>}
      control={
        <Button size="sm" icon={copied ? Check : Copy} onClick={() => copy(url)}>
          {copied ? "Copied" : "Copy"}
        </Button>
      }
    />
  );
}

/** cloudflared missing (with its install line and "Check again"), or the tunnel failing. */
function Problem({ s, busy, onCheck, onRetry }: { s: RemoteStatus; busy: boolean; onCheck(): void; onRetry(): void }) {
  const missing = s.error?.code === "cloudflared_missing" || (s.state === "off" && !s.cloudflared.found);
  if (missing)
    return (
      <div className="px-settings-inset py-3">
        <Notice
          form="block"
          tone="warn"
          title="cloudflared is not installed"
          command={s.cloudflared.install}
          actions={
            <Button size="sm" onClick={onCheck} disabled={busy}>
              Check again
            </Button>
          }
        >
          Remote access needs it to reach this computer from your phone. Install it, then check again.
        </Notice>
      </div>
    );
  if (s.state !== "error" || !s.error) return null;
  return (
    <div className="px-settings-inset py-3">
      <Notice
        form="block"
        tone="error"
        title={s.error.message}
        actions={
          <Button size="sm" onClick={onRetry} disabled={busy}>
            Retry
          </Button>
        }
      >
        {s.error.hint}
        {s.error.details && <pre className="mt-2 max-h-32 overflow-auto font-mono text-xs whitespace-pre-wrap text-fg-3">{s.error.details}</pre>}
      </Notice>
    </div>
  );
}
