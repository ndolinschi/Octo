import { useState } from "react";
import { isTauri } from "../native/ipc";
import { PairingFlow } from "./PairingFlow";
import { normalizeBaseUrl } from "./qrPayload";
import type { DiscoveredHost, HostProfile } from "./types";

export function HostPickerScreen({
  hosts,
  discoveredHosts,
  connectingHostId,
  connectionError,
  initialPairingUri,
  onSelectHost,
  onBrowseOffline,
  onForgetHost,
  onPaired,
  onUpdateTunnelUrl,
  onRefreshDiscovery,
  onOpenLocalDrawer,
  onOpenDemo,
}: {
  hosts: HostProfile[];
  discoveredHosts: DiscoveredHost[];
  connectingHostId: string | null;
  connectionError: string | null;
  initialPairingUri?: string | undefined;
  onSelectHost(host: HostProfile): void;
  onBrowseOffline(host: HostProfile): void;
  onForgetHost(hostId: string): void;
  onPaired(profile: HostProfile, token: string): void;
  onUpdateTunnelUrl?: (hostId: string, tunnelUrl: string) => void;
  onRefreshDiscovery?: () => void;
  onOpenLocalDrawer(): void;
  onOpenDemo(): void;
}) {
  const [pairingTargetUrl, setPairingTargetUrl] = useState<string | undefined>(undefined);
  const [manualPairing, setManualPairing] = useState(false);
  const [dismissedPairingUri, setDismissedPairingUri] = useState<string | undefined>(undefined);
  const [editingTunnelHostId, setEditingTunnelHostId] = useState<string | null>(null);
  const [tunnelDraft, setTunnelDraft] = useState("");
  const [tunnelEditErr, setTunnelEditErr] = useState<string | null>(null);
  const hasIncomingUri = Boolean(initialPairingUri) && dismissedPairingUri !== initialPairingUri;
  const showPairing = manualPairing || hasIncomingUri || hosts.length === 0;
  const showNearbySection = isTauri() || discoveredHosts.length > 0;

  if (showPairing) {
    const activePairingUri = hasIncomingUri ? initialPairingUri : undefined;
    return (
      <div
        className="flex min-h-dvh flex-col justify-between bg-window text-fg"
        style={{
          paddingTop: "calc(2rem + var(--octo-safe-top, 0px))",
          paddingBottom: "calc(2rem + var(--octo-safe-bottom, 0px))",
          paddingLeft: "calc(1.5rem + var(--octo-safe-left, 0px))",
          paddingRight: "calc(1.5rem + var(--octo-safe-right, 0px))",
        }}
      >
        <div className="mx-auto w-full max-w-md">
          <div className="mb-6 flex items-center justify-between">
            <div>
              <h1 className="text-xl font-semibold text-fg">Octo</h1>
              <p className="text-xs text-fg-3">iPad & iPhone companion</p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onOpenLocalDrawer}
                className="min-h-[36px] rounded-md border border-line px-2.5 py-1.5 text-xs text-fg-2 hover:bg-hover hover:text-fg touch:min-h-[44px]"
              >
                Local notes
              </button>
              <button
                type="button"
                onClick={onOpenDemo}
                className="min-h-[36px] rounded-md border border-line px-2.5 py-1.5 text-xs text-fg-2 hover:bg-hover hover:text-fg touch:min-h-[44px]"
              >
                Demo
              </button>
            </div>
          </div>

          <PairingFlow
            key={activePairingUri ?? pairingTargetUrl ?? "manual"}
            initialRawInput={activePairingUri}
            initialBaseUrl={pairingTargetUrl}
            discoveredHosts={discoveredHosts}
            onPaired={onPaired}
            onRefreshDiscovery={onRefreshDiscovery}
            onCancel={
              hosts.length > 0
                ? () => {
                    setManualPairing(false);
                    setDismissedPairingUri(initialPairingUri);
                  }
                : undefined
            }
          />
        </div>
        <p className="mx-auto mt-6 max-w-md text-center text-xs text-fg-3">
          Turn on <span className="text-fg-2">Local Wi-Fi access</span> or <span className="text-fg-2">Remote access</span> in Settings on your laptop to pair.
        </p>
      </div>
    );
  }

  return (
    <div
      className="flex min-h-dvh flex-col bg-window text-fg"
      style={{
        paddingTop: "calc(2rem + var(--octo-safe-top, 0px))",
        paddingBottom: "calc(2rem + var(--octo-safe-bottom, 0px))",
        paddingLeft: "calc(1.5rem + var(--octo-safe-left, 0px))",
        paddingRight: "calc(1.5rem + var(--octo-safe-right, 0px))",
      }}
    >
      <div className="mx-auto flex w-full max-w-xl flex-col gap-6">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-xl font-semibold text-fg">Connect to a laptop</h1>
            <p className="text-xs text-fg-3">Connects over local Wi-Fi when nearby, or falls back to your Cloudflare tunnel.</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={onOpenLocalDrawer}
              className="min-h-[36px] rounded-md border border-line px-3 py-1.5 text-xs text-fg-2 hover:bg-hover hover:text-fg touch:min-h-[44px]"
            >
              On this iPad
            </button>
            <button
              type="button"
              onClick={onOpenDemo}
              className="min-h-[36px] rounded-md border border-line px-3 py-1.5 text-xs text-fg-2 hover:bg-hover hover:text-fg touch:min-h-[44px]"
            >
              Demo
            </button>
            <button
              type="button"
              onClick={() => {
                setPairingTargetUrl(undefined);
                setDismissedPairingUri(initialPairingUri);
                setManualPairing(true);
              }}
              className="min-h-[36px] rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-fg hover:opacity-92 touch:min-h-[44px]"
            >
              Pair laptop
            </button>
          </div>
        </header>

        {connectionError && <div className="rounded-lg border border-err/40 bg-err/10 px-4 py-3 text-sm text-err">{connectionError}</div>}

        <section className="flex flex-col gap-2">
          <h2 className="text-xs font-medium tracking-wide text-fg-3 uppercase">Saved laptops</h2>
          <div className="flex flex-col gap-2">
            {hosts.map((host) => {
              const nearby = discoveredHosts.some((d) => d.hostId && d.hostId === host.hostId);
              const busy = connectingHostId === host.hostId;
              const isEditingTunnel = editingTunnelHostId === host.hostId;
              return (
                <div key={host.hostId} className="flex flex-col gap-3 rounded-xl border border-line bg-panel p-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate text-sm font-medium text-fg">{host.name}</span>
                        {nearby && <span className="rounded-full bg-ok/15 px-2 py-0.5 text-[11px] font-medium text-ok">Nearby Wi-Fi</span>}
                        {host.tunnelUrl && <span className="rounded-full border border-line px-2 py-0.5 text-[11px] text-fg-2">Remote saved</span>}
                        {host.fullWorkspace && !host.readOnly && (
                          <span className="rounded-full border border-line px-2 py-0.5 text-[11px] text-fg-2">Full workspace on LAN</span>
                        )}
                        {host.readOnly && <span className="rounded-full border border-line px-2 py-0.5 text-[11px] text-fg-3">Read-only</span>}
                      </div>
                      <p className="mt-1 truncate font-mono text-xs text-fg-3">{host.lanUrls[0] ? `Wi-Fi: ${host.lanUrls[0]}` : "Wi-Fi: not saved"}</p>
                      {host.tunnelUrl && <p className="mt-0.5 truncate font-mono text-xs text-fg-3">Remote: {host.tunnelUrl}</p>}
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => onForgetHost(host.hostId)}
                        className="min-h-[36px] rounded-md px-2.5 py-1.5 text-xs text-fg-3 hover:text-err touch:min-h-[44px]"
                      >
                        Forget
                      </button>
                      {onUpdateTunnelUrl && (
                        <button
                          type="button"
                          onClick={() => {
                            if (isEditingTunnel) {
                              setEditingTunnelHostId(null);
                              setTunnelEditErr(null);
                            } else {
                              setEditingTunnelHostId(host.hostId);
                              setTunnelDraft(host.tunnelUrl ?? "");
                              setTunnelEditErr(null);
                            }
                          }}
                          className="min-h-[36px] rounded-md border border-line px-2.5 py-1.5 text-xs text-fg-2 hover:bg-hover hover:text-fg touch:min-h-[44px]"
                        >
                          {host.tunnelUrl ? "Remote URL" : "+ Remote URL"}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => onBrowseOffline(host)}
                        className="min-h-[36px] rounded-md border border-line px-3 py-1.5 text-xs text-fg-2 hover:bg-hover hover:text-fg touch:min-h-[44px]"
                      >
                        Offline cache
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => onSelectHost(host)}
                        className="min-h-[36px] rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-fg hover:opacity-92 disabled:opacity-50 touch:min-h-[44px]"
                      >
                        {busy ? "Connecting…" : "Connect"}
                      </button>
                    </div>
                  </div>
                  {isEditingTunnel && (
                    <div className="flex flex-col gap-1.5 border-t border-line pt-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <input
                          type="url"
                          value={tunnelDraft}
                          onChange={(e) => {
                            setTunnelDraft(e.target.value);
                            setTunnelEditErr(null);
                          }}
                          placeholder="https://….trycloudflare.com"
                          className="min-w-0 flex-1 rounded-md border border-line bg-raised px-3 py-1.5 font-mono text-xs text-fg placeholder:text-fg-3 touch:min-h-[44px] touch:text-input-touch"
                        />
                        <button
                          type="button"
                          onClick={() => {
                            const norm = normalizeBaseUrl(tunnelDraft);
                            if (!norm) {
                              setTunnelEditErr("Enter a valid https:// or http:// URL.");
                              return;
                            }
                            setEditingTunnelHostId(null);
                            setTunnelEditErr(null);
                            onUpdateTunnelUrl?.(host.hostId, norm);
                          }}
                          className="min-h-[36px] rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-fg hover:opacity-92 touch:min-h-[44px]"
                        >
                          Save & connect
                        </button>
                      </div>
                      {tunnelEditErr && <p className="text-xs text-err">{tunnelEditErr}</p>}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>

        {showNearbySection && (
          <section className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-xs font-medium tracking-wide text-fg-3 uppercase">Nearby on Wi-Fi (Bonjour)</h2>
              {onRefreshDiscovery && (
                <button
                  type="button"
                  onClick={onRefreshDiscovery}
                  className="rounded px-2 py-1 text-xs text-fg-3 hover:bg-hover hover:text-fg touch:min-h-[36px]"
                >
                  Refresh
                </button>
              )}
            </div>
            {discoveredHosts.length === 0 ? (
              <p className="rounded-xl border border-dashed border-line bg-panel px-4 py-3 text-xs text-fg-3">
                Searching Wi-Fi for laptops with Local Wi-Fi access enabled…
              </p>
            ) : (
              <div className="flex flex-col gap-2">
                {discoveredHosts.map((d) => {
                  const saved = d.hostId ? hosts.find((h) => h.hostId === d.hostId) : undefined;
                  return (
                    <div
                      key={`${d.hostId ?? d.name}-${d.urls[0] ?? ""}`}
                      className="flex items-center justify-between gap-3 rounded-xl border border-line bg-panel p-3.5"
                    >
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium text-fg">{d.hostName ?? d.name}</p>
                        <p className="truncate font-mono text-xs text-fg-3">{d.urls[0] ?? "Resolving…"}</p>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          if (saved) {
                            onSelectHost({ ...saved, lanUrls: [...new Set([...d.urls, ...saved.lanUrls])] });
                          } else {
                            setPairingTargetUrl(d.urls[0]);
                            setDismissedPairingUri(initialPairingUri);
                            setManualPairing(true);
                          }
                        }}
                        className="min-h-[36px] rounded-md border border-line px-3 py-1.5 text-xs text-fg hover:bg-hover touch:min-h-[44px]"
                      >
                        {saved ? "Connect" : "Pair"}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  );
}
