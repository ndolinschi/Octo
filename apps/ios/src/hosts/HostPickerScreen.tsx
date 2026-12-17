import { useEffect, useMemo, useState } from "react";
import { DEMO_HOSTS } from "../demo/parallelDemoConstants";
import { isTauri } from "../native/ipc";
import type { ConnectedTarget } from "../WorkspaceShell";
import { PairingFlow } from "./PairingFlow";
import { normalizeBaseUrl } from "./qrPayload";
import type { DiscoveredHost, HostProfile } from "./types";

function disambiguateHostDisplayNames(hosts: readonly HostProfile[]): Map<string, string> {
  const counts = new Map<string, number>();
  const baseById = new Map<string, string>();
  for (const host of hosts) {
    const base = host.nickname?.trim() || host.name.trim() || "Computer";
    baseById.set(host.hostId, base);
    counts.set(base, (counts.get(base) ?? 0) + 1);
  }
  const seen = new Map<string, number>();
  const used = new Set<string>();
  const out = new Map<string, string>();
  for (const host of hosts) {
    const base = baseById.get(host.hostId) ?? "Computer";
    if ((counts.get(base) ?? 0) <= 1 && !used.has(base)) {
      used.add(base);
      out.set(host.hostId, base);
      continue;
    }
    let idx = (seen.get(base) ?? 0) + 1;
    let candidate = idx === 1 ? base : `${base} ${idx}`;
    while (used.has(candidate)) {
      idx += 1;
      candidate = `${base} ${idx}`;
    }
    seen.set(base, idx);
    used.add(candidate);
    out.set(host.hostId, candidate);
  }
  return out;
}

export function HostPickerScreen({
  hosts,
  discoveredHosts,
  connectedTargets = [],
  canReturnToWorkspace = false,
  connectingHostId,
  connectionError,
  initialPairingUri,
  demoMode = false,
  demoHostIds = [],
  onReturnToWorkspace,
  onSelectHost,
  onConnectAll,
  onDisconnectHost,
  onBrowseOffline,
  onRenameHost,
  onForgetHost,
  onPaired,
  onUpdateTunnelUrl,
  onRefreshDiscovery,
  onOpenLocalDrawer,
  onOpenDemo,
  onToggleDemoHost,
}: {
  hosts: HostProfile[];
  discoveredHosts: DiscoveredHost[];
  connectedTargets?: readonly ConnectedTarget[];
  canReturnToWorkspace?: boolean;
  connectingHostId: string | null;
  connectionError: string | null;
  initialPairingUri?: string | undefined;
  demoMode?: boolean;
  demoHostIds?: readonly string[];
  onReturnToWorkspace?: () => void;
  onSelectHost(host: HostProfile): void;
  onConnectAll?: () => void;
  onDisconnectHost?: (hostId: string) => void;
  onBrowseOffline(host: HostProfile): void;
  onRenameHost?: (hostId: string, nickname: string | null) => void;
  onForgetHost(hostId: string): void;
  onPaired(profile: HostProfile, token: string): void;
  onUpdateTunnelUrl?: (hostId: string, tunnelUrl: string) => void;
  onRefreshDiscovery?: () => void;
  onOpenLocalDrawer(): void;
  onOpenDemo(): void;
  onToggleDemoHost?: (hostId: string, enabled: boolean) => void;
}) {
  const [pairingTargetUrl, setPairingTargetUrl] = useState<string | undefined>(undefined);
  const [manualPairing, setManualPairing] = useState(false);
  const [dismissedPairingUri, setDismissedPairingUri] = useState<string | undefined>(undefined);
  const [editingTunnelHostId, setEditingTunnelHostId] = useState<string | null>(null);
  const [tunnelDraft, setTunnelDraft] = useState("");
  const [tunnelEditErr, setTunnelEditErr] = useState<string | null>(null);
  const [renamingHostId, setRenamingHostId] = useState<string | null>(null);
  const [nicknameDraft, setNicknameDraft] = useState("");

  const hasIncomingUri = Boolean(initialPairingUri) && dismissedPairingUri !== initialPairingUri;
  const showPairing = manualPairing || hasIncomingUri || (!demoMode && hosts.length === 0);
  const showNearbySection = isTauri() || discoveredHosts.length > 0;

  const targetByHostId = useMemo(() => new Map(connectedTargets.map((target) => [target.host.hostId, target])), [connectedTargets]);
  const demoEnabledIds = useMemo(() => new Set(demoHostIds), [demoHostIds]);
  const displayNames = useMemo(() => disambiguateHostDisplayNames(hosts), [hosts]);
  const demoDisplayNames = useMemo(() => disambiguateHostDisplayNames(DEMO_HOSTS), []);
  const connectedCount = connectedTargets.length + (demoMode ? demoEnabledIds.size : 0);
  const hasUnconnectedSaved = hosts.some((host) => !targetByHostId.has(host.hostId));
  const showConnectAll = Boolean(onConnectAll) && hosts.length > 1 && hasUnconnectedSaved;

  useEffect(() => {
    if (!canReturnToWorkspace || showPairing || !onReturnToWorkspace) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onReturnToWorkspace();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [canReturnToWorkspace, showPairing, onReturnToWorkspace]);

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
            onPaired={(profile, token) => {
              setManualPairing(false);
              setDismissedPairingUri(initialPairingUri);
              onPaired(profile, token);
            }}
            {...(onRefreshDiscovery ? { onRefreshDiscovery } : {})}
            {...(hosts.length > 0 || demoMode || canReturnToWorkspace
              ? {
                  onCancel: () => {
                    setManualPairing(false);
                    setDismissedPairingUri(initialPairingUri);
                  },
                }
              : {})}
          />
        </div>
        <p className="mx-auto mt-6 max-w-md text-center text-xs text-fg-3">
          Turn on <span className="text-fg-2">Local Wi-Fi access</span> or <span className="text-fg-2">Remote access</span> in Settings on your computer to
          pair.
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
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-xl font-semibold text-fg">Computers</h1>
              {connectedCount > 0 && <span className="rounded-full bg-ok/15 px-2.5 py-0.5 text-xs font-medium text-ok">{connectedCount} connected</span>}
            </div>
            <p className="text-xs text-fg-3">Connect multiple computers at the same time to switch between their projects in parallel.</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {canReturnToWorkspace && onReturnToWorkspace && (
              <button
                type="button"
                onClick={onReturnToWorkspace}
                className="min-h-[36px] rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-fg hover:opacity-92 touch:min-h-[44px]"
              >
                Back to workspace
              </button>
            )}
            {showConnectAll && (
              <button
                type="button"
                onClick={onConnectAll}
                className="min-h-[36px] rounded-md border border-line px-3 py-1.5 text-xs font-medium text-fg hover:bg-hover touch:min-h-[44px]"
              >
                Connect all
              </button>
            )}
            <button
              type="button"
              onClick={onOpenLocalDrawer}
              className="min-h-[36px] rounded-md border border-line px-3 py-1.5 text-xs text-fg-2 hover:bg-hover hover:text-fg touch:min-h-[44px]"
            >
              On this iPad
            </button>
            {!demoMode && (
              <button
                type="button"
                onClick={onOpenDemo}
                className="min-h-[36px] rounded-md border border-line px-3 py-1.5 text-xs text-fg-2 hover:bg-hover hover:text-fg touch:min-h-[44px]"
              >
                Demo
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setPairingTargetUrl(undefined);
                setDismissedPairingUri(initialPairingUri);
                setManualPairing(true);
              }}
              className={
                canReturnToWorkspace
                  ? "min-h-[36px] rounded-md border border-line px-3 py-1.5 text-xs text-fg-2 hover:bg-hover hover:text-fg touch:min-h-[44px]"
                  : "min-h-[36px] rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-fg hover:opacity-92 touch:min-h-[44px]"
              }
            >
              Pair computer
            </button>
          </div>
        </header>

        {connectionError && <div className="rounded-lg border border-err/40 bg-err/10 px-4 py-3 text-sm text-err">{connectionError}</div>}

        {demoMode && (
          <section className="flex flex-col gap-2">
            <h2 className="text-xs font-medium tracking-wide text-fg-3 uppercase">Demo computers</h2>
            <div className="flex flex-col gap-2">
              {DEMO_HOSTS.map((demoHost) => {
                const label = demoDisplayNames.get(demoHost.hostId) ?? demoHost.name;
                const enabled = demoEnabledIds.has(demoHost.hostId);
                return (
                  <div
                    key={demoHost.hostId}
                    data-demo-host={demoHost.hostId}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-panel p-4"
                  >
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate text-sm font-medium text-fg">{label}</span>
                        {enabled ? (
                          <span className="rounded-full bg-ok/15 px-2 py-0.5 text-[11px] font-medium text-ok">Connected · Demo</span>
                        ) : (
                          <span className="rounded-full border border-line px-2 py-0.5 text-[11px] text-fg-3">Disconnected</span>
                        )}
                      </div>
                      <p className="mt-1 truncate font-mono text-xs text-fg-3">{demoHost.lanUrls[0] ?? "Demo workspace"}</p>
                    </div>
                    {onToggleDemoHost && (
                      <div className="flex shrink-0 items-center gap-2">
                        {enabled && canReturnToWorkspace && onReturnToWorkspace && (
                          <button
                            type="button"
                            onClick={onReturnToWorkspace}
                            className="min-h-[36px] rounded-md border border-line px-3 py-1.5 text-xs text-fg-2 hover:bg-hover hover:text-fg touch:min-h-[44px]"
                          >
                            Open
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => onToggleDemoHost(demoHost.hostId, !enabled)}
                          className={
                            enabled
                              ? "min-h-[36px] rounded-md border border-line px-3 py-1.5 text-xs text-fg-2 hover:bg-hover hover:text-fg touch:min-h-[44px]"
                              : "min-h-[36px] rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-fg hover:opacity-92 touch:min-h-[44px]"
                          }
                        >
                          {enabled ? "Disconnect" : "Add to workspace"}
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {hosts.length > 0 && (
          <section className="flex flex-col gap-2">
            <h2 className="text-xs font-medium tracking-wide text-fg-3 uppercase">Saved computers</h2>
            <div className="flex flex-col gap-2">
              {hosts.map((host) => {
                const nearby = discoveredHosts.some((d) => d.hostId && d.hostId === host.hostId);
                const busy = connectingHostId === host.hostId;
                const target = targetByHostId.get(host.hostId);
                const isConnected = Boolean(target);
                const isEditingTunnel = editingTunnelHostId === host.hostId;
                const isRenaming = renamingHostId === host.hostId;
                const displayName = displayNames.get(host.hostId) ?? host.nickname?.trim() ?? host.name;

                let statusBadge = null;
                if (target) {
                  if (target.offlineOnly) {
                    statusBadge = <span className="rounded-full bg-warn/15 px-2 py-0.5 text-[11px] font-medium text-warn">Offline cache</span>;
                  } else if (target.status === "auth_error") {
                    statusBadge = <span className="rounded-full bg-err/15 px-2 py-0.5 text-[11px] font-medium text-err">Pairing expired</span>;
                  } else if (target.status === "reconnecting") {
                    statusBadge = <span className="rounded-full bg-warn/15 px-2 py-0.5 text-[11px] font-medium text-warn">Reconnecting…</span>;
                  } else if (target.status === "offline") {
                    statusBadge = <span className="rounded-full bg-err/15 px-2 py-0.5 text-[11px] font-medium text-err">Offline</span>;
                  } else if (target.transport === "lan") {
                    statusBadge = <span className="rounded-full bg-ok/15 px-2 py-0.5 text-[11px] font-medium text-ok">Connected · Wi-Fi</span>;
                  } else {
                    statusBadge = <span className="rounded-full bg-ok/15 px-2 py-0.5 text-[11px] font-medium text-ok">Connected · Tunnel</span>;
                  }
                } else if (nearby) {
                  statusBadge = <span className="rounded-full bg-ok/15 px-2 py-0.5 text-[11px] font-medium text-ok">Nearby Wi-Fi</span>;
                }

                const needsReconnect = target != null && (target.status === "offline" || target.status === "auth_error" || target.offlineOnly);

                return (
                  <div key={host.hostId} data-host-id={host.hostId} className="flex flex-col gap-3 rounded-xl border border-line bg-panel p-4">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate text-sm font-medium text-fg">{displayName}</span>
                          {host.nickname && host.nickname.trim() !== host.name && <span className="truncate text-xs text-fg-3">({host.name})</span>}
                          {statusBadge}
                          {host.tunnelUrl && <span className="rounded-full border border-line px-2 py-0.5 text-[11px] text-fg-2">Remote saved</span>}
                          {host.fullWorkspace && !host.readOnly && (
                            <span className="rounded-full border border-line px-2 py-0.5 text-[11px] text-fg-2">Full workspace on LAN</span>
                          )}
                          {host.readOnly && <span className="rounded-full border border-line px-2 py-0.5 text-[11px] text-fg-3">Read-only</span>}
                        </div>
                        <p className="mt-1 truncate font-mono text-xs text-fg-3">{host.lanUrls[0] ? `Wi-Fi: ${host.lanUrls[0]}` : "Wi-Fi: not saved"}</p>
                        {host.tunnelUrl && <p className="mt-0.5 truncate font-mono text-xs text-fg-3">Remote: {host.tunnelUrl}</p>}
                        {target?.error && <p className="mt-1 text-xs text-err">{target.error}</p>}
                      </div>
                      <div className="flex shrink-0 flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => onForgetHost(host.hostId)}
                          className="min-h-[36px] rounded-md px-2.5 py-1.5 text-xs text-fg-3 hover:text-err touch:min-h-[44px]"
                        >
                          Forget
                        </button>
                        {onRenameHost && (
                          <button
                            type="button"
                            onClick={() => {
                              if (isRenaming) {
                                setRenamingHostId(null);
                              } else {
                                setRenamingHostId(host.hostId);
                                setNicknameDraft(host.nickname ?? "");
                              }
                            }}
                            className="min-h-[36px] rounded-md border border-line px-2.5 py-1.5 text-xs text-fg-2 hover:bg-hover hover:text-fg touch:min-h-[44px]"
                          >
                            Rename
                          </button>
                        )}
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
                        {!target?.offlineOnly && (
                          <button
                            type="button"
                            onClick={() => onBrowseOffline(host)}
                            className="min-h-[36px] rounded-md border border-line px-3 py-1.5 text-xs text-fg-2 hover:bg-hover hover:text-fg touch:min-h-[44px]"
                          >
                            Offline cache
                          </button>
                        )}
                        {isConnected && target ? (
                          <>
                            {needsReconnect ? (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => onSelectHost(host)}
                                className="min-h-[36px] rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-fg hover:opacity-92 disabled:opacity-50 touch:min-h-[44px]"
                              >
                                {busy ? "Connecting…" : "Reconnect"}
                              </button>
                            ) : (
                              canReturnToWorkspace &&
                              onReturnToWorkspace && (
                                <button
                                  type="button"
                                  onClick={onReturnToWorkspace}
                                  className="min-h-[36px] rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-fg hover:opacity-92 touch:min-h-[44px]"
                                >
                                  Open
                                </button>
                              )
                            )}
                            {onDisconnectHost && (
                              <button
                                type="button"
                                onClick={() => onDisconnectHost(host.hostId)}
                                className="min-h-[36px] rounded-md border border-line px-3 py-1.5 text-xs text-fg-2 hover:bg-hover hover:text-fg touch:min-h-[44px]"
                              >
                                Disconnect
                              </button>
                            )}
                          </>
                        ) : (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => onSelectHost(host)}
                            className="min-h-[36px] rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-fg hover:opacity-92 disabled:opacity-50 touch:min-h-[44px]"
                          >
                            {busy ? "Connecting…" : connectedCount > 0 ? "Add to workspace" : "Connect"}
                          </button>
                        )}
                      </div>
                    </div>
                    {isRenaming && onRenameHost && (
                      <div className="flex flex-wrap items-center gap-2 border-t border-line pt-3">
                        <input
                          type="text"
                          value={nicknameDraft}
                          onChange={(e) => setNicknameDraft(e.target.value)}
                          placeholder={host.name}
                          aria-label={`Nickname for ${displayName}`}
                          className="min-w-0 flex-1 rounded-md border border-line bg-raised px-3 py-1.5 text-xs text-fg placeholder:text-fg-3 touch:min-h-[44px] touch:text-input-touch"
                        />
                        <button
                          type="button"
                          onClick={() => {
                            const trimmed = nicknameDraft.trim();
                            onRenameHost(host.hostId, trimmed.length > 0 ? trimmed : null);
                            setRenamingHostId(null);
                          }}
                          className="min-h-[36px] rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-fg hover:opacity-92 touch:min-h-[44px]"
                        >
                          Save
                        </button>
                        {host.nickname && (
                          <button
                            type="button"
                            onClick={() => {
                              onRenameHost(host.hostId, null);
                              setRenamingHostId(null);
                            }}
                            className="min-h-[36px] rounded-md border border-line px-2.5 py-1.5 text-xs text-fg-2 hover:bg-hover hover:text-fg touch:min-h-[44px]"
                          >
                            Reset
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => setRenamingHostId(null)}
                          className="min-h-[36px] rounded-md px-2.5 py-1.5 text-xs text-fg-3 hover:text-fg touch:min-h-[44px]"
                        >
                          Cancel
                        </button>
                      </div>
                    )}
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
        )}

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
                Searching Wi-Fi for computers with Local Wi-Fi access enabled…
              </p>
            ) : (
              <div className="flex flex-col gap-2">
                {discoveredHosts.map((d) => {
                  const saved = d.hostId ? hosts.find((h) => h.hostId === d.hostId) : undefined;
                  const isConnected = d.hostId ? targetByHostId.has(d.hostId) : false;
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
                        disabled={isConnected && !(canReturnToWorkspace && onReturnToWorkspace)}
                        onClick={() => {
                          if (isConnected) {
                            onReturnToWorkspace?.();
                          } else if (saved) {
                            onSelectHost({ ...saved, lanUrls: [...new Set([...d.urls, ...saved.lanUrls])] });
                          } else {
                            setPairingTargetUrl(d.urls[0]);
                            setDismissedPairingUri(initialPairingUri);
                            setManualPairing(true);
                          }
                        }}
                        className="min-h-[36px] rounded-md border border-line px-3 py-1.5 text-xs text-fg hover:bg-hover disabled:opacity-60 touch:min-h-[44px]"
                      >
                        {isConnected ? "Connected" : saved ? (connectedCount > 0 ? "Add" : "Connect") : "Pair"}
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
