import type { HostProfile, PairingClaimMe, TransportKind } from "../hosts/types";

export class ConnectionError extends Error {
  readonly reason: "auth_expired" | "pending" | "offline" | "host_mismatch";
  constructor(reason: "auth_expired" | "pending" | "offline" | "host_mismatch", message: string) {
    super(message);
    this.name = "ConnectionError";
    this.reason = reason;
  }
}

export type ResolvedEndpoint = {
  baseUrl: string;
  transport: TransportKind;
  me: PairingClaimMe;
};

type FetchFn = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

async function probeEndpoint(
  baseUrl: string,
  expectedHostId: string | undefined,
  token: string,
  fetchFn: FetchFn,
  timeoutMs: number,
  fallbackTransport: TransportKind,
): Promise<{ status: "ok"; res: ResolvedEndpoint } | { status: "auth_expired" | "pending" | "mismatch" | "unreachable"; msg?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetchFn(`${baseUrl.replace(/\/+$/, "")}/pair/me`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
    if (resp.status === 401) {
      return { status: "auth_expired", msg: "This iPad was removed or expired on the laptop." };
    }
    if (!resp.ok) {
      return { status: "unreachable" };
    }
    const me = (await resp.json()) as PairingClaimMe;
    if (expectedHostId && me.host_id && me.host_id !== expectedHostId) {
      return { status: "mismatch", msg: "Address belongs to a different laptop." };
    }
    if (me.status === "pending") {
      return { status: "pending", msg: "Waiting for you to tap Allow on your laptop." };
    }
    const transport: TransportKind = me.transport ?? fallbackTransport;
    return {
      status: "ok",
      res: {
        baseUrl: baseUrl.replace(/\/+$/, ""),
        transport,
        me,
      },
    };
  } catch {
    return { status: "unreachable" };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolves the best active endpoint for a saved laptop:
 * 1) Probes all known/discovered LAN URLs first (`timeoutMs`, default 1500ms) verifying `host_id`.
 * 2) Falls back to Cloudflare `tunnelUrl` (`tunnelTimeoutMs`, default 5000ms).
 */
export async function resolveEndpoint(opts: {
  host: Pick<HostProfile, "hostId" | "lanUrls" | "tunnelUrl">;
  discoveredLanUrls?: readonly string[];
  token: string;
  fetchFn: FetchFn;
  lanTimeoutMs?: number;
  tunnelTimeoutMs?: number;
}): Promise<ResolvedEndpoint> {
  const lanCandidates = [...new Set([...(opts.discoveredLanUrls ?? []), ...opts.host.lanUrls])];
  let sawPending = false;
  let sawAuthExpired = false;

  if (lanCandidates.length > 0) {
    const results = await Promise.all(
      lanCandidates.map((url) => probeEndpoint(url, opts.host.hostId, opts.token, opts.fetchFn, opts.lanTimeoutMs ?? 1500, "lan")),
    );
    const hit = results.find((r): r is { status: "ok"; res: ResolvedEndpoint } => r.status === "ok");
    if (hit) return hit.res;
    if (results.some((r) => r.status === "pending")) sawPending = true;
    if (results.some((r) => r.status === "auth_expired")) sawAuthExpired = true;
  }

  if (opts.host.tunnelUrl) {
    const res = await probeEndpoint(opts.host.tunnelUrl, opts.host.hostId, opts.token, opts.fetchFn, opts.tunnelTimeoutMs ?? 5000, "tunnel");
    if (res.status === "ok") return res.res;
    if (res.status === "pending") sawPending = true;
    if (res.status === "auth_expired") sawAuthExpired = true;
  }

  if (sawAuthExpired) throw new ConnectionError("auth_expired", "This device token is no longer active on the laptop.");
  if (sawPending) throw new ConnectionError("pending", "Waiting for you to tap Allow on your laptop.");
  throw new ConnectionError("offline", "Your laptop is unreachable on Wi-Fi or tunnel.");
}
