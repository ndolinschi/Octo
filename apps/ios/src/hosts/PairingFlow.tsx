import { useEffect, useRef, useState } from "react";
import { isTauri } from "../native/ipc";
import { createNativeFetch } from "../transport/nativeFetch";
import { formatPairingCode, normalizeBaseUrl, parsePairingInput } from "./qrPayload";
import type { DiscoveredHost, HostProfile, PairingClaimMe } from "./types";

function defaultDeviceName(): string {
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  if (ua.includes("iPhone")) return "iPhone";
  if (ua.includes("iPad") || (ua.includes("Macintosh") && ua.includes("Mobile"))) return "iPad";
  return "iPad";
}

export function PairingFlow({
  initialRawInput,
  initialBaseUrl,
  discoveredHosts,
  onPaired,
  onCancel,
  onRefreshDiscovery,
}: {
  initialRawInput?: string | undefined;
  initialBaseUrl?: string | undefined;
  discoveredHosts: DiscoveredHost[];
  onPaired(profile: HostProfile, token: string): void;
  onCancel?: (() => void) | undefined;
  onRefreshDiscovery?: (() => void) | undefined;
}) {
  const initialParsed = initialRawInput ? parsePairingInput(initialRawInput) : null;
  const [qrInput, setQrInput] = useState(initialRawInput ?? "");
  const [baseUrl, setBaseUrl] = useState(initialParsed?.preferredBaseUrl ?? initialBaseUrl ?? discoveredHosts[0]?.urls[0] ?? "");
  const [baseUrlTouched, setBaseUrlTouched] = useState(Boolean(initialParsed?.preferredBaseUrl ?? initialBaseUrl));
  const [code, setCode] = useState(initialParsed?.code ?? "");
  const [deviceName, setDeviceName] = useState(defaultDeviceName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingState, setPendingState] = useState<{
    token: string;
    deviceId: string;
    baseUrl: string;
    lanUrls: string[];
    tunnelUrl?: string;
    hostId?: string;
    hostName?: string;
  } | null>(null);
  const pollStop = useRef(false);
  const effectiveBaseUrl = baseUrlTouched ? baseUrl : baseUrl || (discoveredHosts[0]?.urls[0] ?? "");
  const showWifiDiscovery = isTauri() || discoveredHosts.length > 0;

  const applyParsedInput = (raw: string) => {
    setQrInput(raw);
    const parsed = parsePairingInput(raw);
    if (!parsed) return;
    setCode(parsed.code);
    if (parsed.preferredBaseUrl) {
      setBaseUrlTouched(true);
      setBaseUrl(parsed.preferredBaseUrl);
    }
  };

  useEffect(() => {
    if (!pendingState) return undefined;
    pollStop.current = false;
    const fetchFn = createNativeFetch();

    const finishWithMe = (me: PairingClaimMe) => {
      const hostId = me.host_id ?? pendingState.hostId ?? `host_${pendingState.deviceId}`;
      const lanUrls = [...new Set([...pendingState.lanUrls, ...(me.lan_urls ?? [])])];
      const tunnelUrl = me.tunnel_url ?? pendingState.tunnelUrl;
      const profile: HostProfile = {
        hostId,
        name: me.host_name ?? pendingState.hostName ?? new URL(pendingState.baseUrl).hostname,
        lanUrls,
        ...(tunnelUrl !== undefined ? { tunnelUrl } : {}),
        deviceId: me.device_id,
        deviceName: me.name,
        pairedAt: new Date().toISOString(),
        lastSeen: new Date().toISOString(),
        lastTransport: me.transport ?? (pendingState.baseUrl.startsWith("https://") ? "tunnel" : "lan"),
        readOnly: me.read_only,
        fullWorkspace: Boolean(me.full_workspace),
        permissions: me.permissions,
      };
      onPaired(profile, pendingState.token);
    };

    const tick = async () => {
      while (!pollStop.current) {
        try {
          const res = await fetchFn(`${pendingState.baseUrl}/pair/me`, {
            headers: { Authorization: `Bearer ${pendingState.token}` },
          });
          if (res.status === 401) {
            setPendingState(null);
            setError("Pairing was denied on the laptop.");
            return;
          }
          if (res.ok) {
            const me = (await res.json()) as PairingClaimMe;
            if (me.status === "active") {
              finishWithMe(me);
              return;
            }
          }
        } catch {
          // Keep polling while waiting for user to click Allow.
        }
        await new Promise((r) => setTimeout(r, 1500));
      }
    };

    void tick();
    return () => {
      pollStop.current = true;
    };
  }, [pendingState, onPaired]);

  const scanQr = async () => {
    if (!isTauri()) {
      setError("Camera QR scan runs in the native iPad app. Paste an octo://pair URI or code below.");
      return;
    }
    setError(null);
    try {
      const scanner = await import("@tauri-apps/plugin-barcode-scanner");
      let perm = await scanner.checkPermissions();
      if (perm !== "granted") {
        perm = await scanner.requestPermissions();
      }
      if (perm !== "granted") {
        setError("Camera access is off. Enable Camera in iPad Settings or enter the code manually.");
        return;
      }
      const res = await scanner.scan({ windowed: false, formats: [scanner.Format.QRCode] });
      if (res.content) applyParsedInput(res.content);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not scan QR code.");
    }
  };

  const submitClaim = async () => {
    setError(null);
    const parsed = parsePairingInput(qrInput);
    const candidateUrl = normalizeBaseUrl(effectiveBaseUrl) ?? parsed?.preferredBaseUrl ?? null;
    const formattedCode = formatPairingCode(code || parsed?.code || "");
    if (!candidateUrl) {
      setError("Enter your laptop's Wi-Fi address or Cloudflare URL.");
      return;
    }
    if (formattedCode.replace("-", "").length !== 8) {
      setError("Enter the 8-character pairing code shown on your laptop.");
      return;
    }

    setBusy(true);
    try {
      const fetchFn = createNativeFetch();
      const res = await fetchFn(`${candidateUrl}/pair/claim`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: formattedCode, name: deviceName.trim() || "iPad" }),
      });
      if (!res.ok) {
        let msg = `Pairing failed (HTTP ${res.status})`;
        try {
          const errJson = (await res.json()) as { error?: { message?: string; hint?: string } };
          if (errJson.error?.message) msg = errJson.error.hint ? `${errJson.error.message} ${errJson.error.hint}` : errJson.error.message;
        } catch {
          // Use default HTTP error message.
        }
        setError(msg);
        return;
      }
      const claimed = (await res.json()) as { device_id: string; name: string; token: string; status: "pending" | "active" };
      const lanUrls = [...new Set([...(parsed?.lanUrls ?? []), ...(candidateUrl.startsWith("http://") ? [candidateUrl] : [])])];
      const tunnelUrl = parsed?.tunnelUrl ?? (candidateUrl.startsWith("https://") ? candidateUrl : undefined);

      if (claimed.status === "active") {
        const meRes = await fetchFn(`${candidateUrl}/pair/me`, {
          headers: { Authorization: `Bearer ${claimed.token}` },
        });
        const me = meRes.ok ? ((await meRes.json()) as PairingClaimMe) : null;
        const hostId = me?.host_id ?? parsed?.hostId ?? `host_${claimed.device_id}`;
        const mergedLanUrls = [...new Set([...lanUrls, ...(me?.lan_urls ?? [])])];
        const mergedTunnelUrl = me?.tunnel_url ?? tunnelUrl;
        onPaired(
          {
            hostId,
            name: me?.host_name ?? parsed?.hostName ?? new URL(candidateUrl).hostname,
            lanUrls: mergedLanUrls,
            ...(mergedTunnelUrl !== undefined ? { tunnelUrl: mergedTunnelUrl } : {}),
            deviceId: claimed.device_id,
            deviceName: claimed.name,
            pairedAt: new Date().toISOString(),
            lastSeen: new Date().toISOString(),
            lastTransport: me?.transport ?? (candidateUrl.startsWith("https://") ? "tunnel" : "lan"),
            readOnly: me?.read_only ?? false,
            fullWorkspace: Boolean(me?.full_workspace),
            permissions: me?.permissions ?? ["read", "send", "answer", "stop"],
          },
          claimed.token,
        );
        return;
      }

      setPendingState({
        token: claimed.token,
        deviceId: claimed.device_id,
        baseUrl: candidateUrl,
        lanUrls,
        ...(tunnelUrl !== undefined ? { tunnelUrl } : {}),
        ...(parsed?.hostId !== undefined ? { hostId: parsed.hostId } : {}),
        ...(parsed?.hostName !== undefined ? { hostName: parsed.hostName } : {}),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not reach laptop.");
    } finally {
      setBusy(false);
    }
  };

  if (pendingState) {
    return (
      <div className="mx-auto flex w-full max-w-md flex-col gap-4 rounded-xl border border-line bg-panel p-6">
        <h2 className="text-lg font-medium text-fg">Allow this iPad on your laptop</h2>
        <p className="text-sm text-fg-2">
          In Octo on your laptop, open <span className="font-medium text-fg">Settings → Remote access</span> and tap{" "}
          <span className="font-medium text-fg">Allow</span> next to <span className="font-medium text-fg">{deviceName || "iPad"}</span>.
        </p>
        <p className="text-xs text-fg-3">Waiting for confirmation on {pendingState.baseUrl}…</p>
        <div className="flex justify-end">
          <button
            type="button"
            onClick={() => {
              pollStop.current = true;
              setPendingState(null);
            }}
            className="rounded-md border border-line px-3 py-1.5 text-sm text-fg-2 hover:bg-hover hover:text-fg touch:min-h-[44px]"
          >
            Cancel
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto flex w-full max-w-md flex-col gap-4 rounded-xl border border-line bg-panel p-6">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-lg font-medium text-fg">Pair with your laptop</h2>
        {onCancel && (
          <button type="button" onClick={onCancel} className="px-2 py-1 text-sm text-fg-3 hover:text-fg touch:min-h-[44px]">
            Back
          </button>
        )}
      </div>

      <button
        type="button"
        onClick={() => void scanQr()}
        className="w-full rounded-lg border border-line bg-raised px-4 py-2.5 text-sm font-medium text-fg hover:bg-hover touch:min-h-[44px]"
      >
        Scan QR code with Camera
      </button>

      {showWifiDiscovery && (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs text-fg-3">Nearby on Wi-Fi</p>
            {onRefreshDiscovery && (
              <button
                type="button"
                onClick={onRefreshDiscovery}
                className="rounded px-1.5 py-0.5 text-[11px] text-fg-3 hover:bg-hover hover:text-fg touch:min-h-[32px]"
              >
                Refresh
              </button>
            )}
          </div>
          {discoveredHosts.length === 0 ? (
            <p className="rounded-md border border-dashed border-line px-3 py-2 text-xs text-fg-3">Searching Wi-Fi for your laptop…</p>
          ) : (
            <div className="flex flex-col gap-1.5">
              {discoveredHosts.map((d) => {
                const url = d.urls[0];
                const selected = Boolean(url && effectiveBaseUrl === url);
                return (
                  <button
                    key={`${d.hostId ?? d.name}-${url ?? ""}`}
                    type="button"
                    onClick={() => {
                      if (!url) return;
                      setBaseUrlTouched(true);
                      setBaseUrl(url);
                    }}
                    className={`flex items-center justify-between gap-2 rounded-md border px-3 py-2 text-left touch:min-h-[44px] ${
                      selected ? "border-primary bg-primary/10 text-fg" : "border-line bg-raised text-fg hover:bg-hover"
                    }`}
                  >
                    <div className="min-w-0">
                      <p className="truncate text-xs font-medium">{d.hostName ?? d.name}</p>
                      <p className="truncate font-mono text-[11px] text-fg-3">{url ?? "Resolving…"}</p>
                    </div>
                    {selected && <span className="shrink-0 rounded-full bg-primary/15 px-2 py-0.5 text-[10px] font-medium text-primary">Selected</span>}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      <div className="flex flex-col gap-1.5">
        <label htmlFor="octo-qr-paste" className="text-xs text-fg-3">
          Or paste QR link / pairing URI
        </label>
        <input
          id="octo-qr-paste"
          type="text"
          value={qrInput}
          onChange={(e) => applyParsedInput(e.target.value)}
          placeholder="octo://pair?code=… or https://…/#pair=…"
          className="rounded-md border border-line bg-raised px-3 py-2 font-mono text-xs text-fg placeholder:text-fg-3 touch:min-h-[44px] touch:text-input-touch"
        />
      </div>

      <div className="flex flex-col gap-1.5">
        <label htmlFor="octo-host-url" className="text-xs text-fg-3">
          Laptop address (Wi-Fi or Cloudflare URL)
        </label>
        <input
          id="octo-host-url"
          type="url"
          value={effectiveBaseUrl}
          onChange={(e) => {
            setBaseUrlTouched(true);
            setBaseUrl(e.target.value);
          }}
          placeholder="http://192.168.1.42:8799 or https://…trycloudflare.com"
          className="rounded-md border border-line bg-raised px-3 py-2 font-mono text-xs text-fg placeholder:text-fg-3 touch:min-h-[44px] touch:text-input-touch"
        />
      </div>

      <div className="grid grid-cols-2 gap-3">
        <div className="flex flex-col gap-1.5">
          <label htmlFor="octo-pair-code" className="text-xs text-fg-3">
            Pairing code
          </label>
          <input
            id="octo-pair-code"
            type="text"
            value={code}
            onChange={(e) => setCode(formatPairingCode(e.target.value))}
            placeholder="ABCD-EFGH"
            className="rounded-md border border-line bg-raised px-3 py-2 font-mono text-sm tracking-widest text-fg placeholder:text-fg-3 touch:min-h-[44px] touch:text-input-touch"
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor="octo-device-name" className="text-xs text-fg-3">
            Device name
          </label>
          <input
            id="octo-device-name"
            type="text"
            value={deviceName}
            onChange={(e) => setDeviceName(e.target.value)}
            placeholder="iPad Pro"
            className="rounded-md border border-line bg-raised px-3 py-2 text-sm text-fg placeholder:text-fg-3 touch:min-h-[44px] touch:text-input-touch"
          />
        </div>
      </div>

      {error && <p className="rounded-md border border-err/40 bg-err/10 px-3 py-2 text-xs text-err">{error}</p>}

      <button
        type="button"
        disabled={busy}
        onClick={() => void submitClaim()}
        className="w-full rounded-lg bg-primary px-4 py-2.5 text-sm font-medium text-primary-fg hover:opacity-92 disabled:opacity-50 touch:min-h-[44px]"
      >
        {busy ? "Pairing…" : "Connect"}
      </button>
    </div>
  );
}
