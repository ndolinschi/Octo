export type ParsedPairing = {
  code: string;
  hostId?: string;
  hostName?: string;
  lanUrls: string[];
  tunnelUrl?: string;
  preferredBaseUrl?: string;
};

/** Normalizes a pairing code to `ABCD-EFGH` using Crockford base32 character normalization. */
export function formatPairingCode(raw: string): string {
  const cleaned = raw
    .toUpperCase()
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1")
    .replace(/[^0-9A-Z]/g, "")
    .slice(0, 8);
  return cleaned.length === 8 ? `${cleaned.slice(0, 4)}-${cleaned.slice(4)}` : cleaned;
}

/** Validates and strips trailing slashes from an HTTP/HTTPS URL origin. */
export function normalizeBaseUrl(raw: string): string | null {
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.origin;
  } catch {
    return null;
  }
}

/**
 * Parses pairing inputs:
 * - `octo://pair?code=...&id=...&name=...&lan=...&tunnel=...`
 * - `https://.../#pair=ABCD1234` or `http://192.168.1.10:8799/#pair=ABCD1234`
 * - Raw `ABCD-EFGH` pairing code (if combined with another selected/manual URL)
 */
export function parsePairingInput(raw: string): ParsedPairing | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (trimmed.toLowerCase().startsWith("octo://")) {
    try {
      const u = new URL(trimmed);
      if (u.hostname !== "pair" && u.pathname !== "//pair" && u.pathname !== "/pair") return null;
      const code = formatPairingCode(u.searchParams.get("code") ?? "");
      if (code.replace("-", "").length !== 8) return null;
      const hostId = u.searchParams.get("id")?.trim() || undefined;
      const hostName = u.searchParams.get("name")?.trim() || undefined;
      const lanUrls: string[] = [];
      for (const lanParam of u.searchParams.getAll("lan")) {
        const norm = normalizeBaseUrl(lanParam);
        if (norm && !lanUrls.includes(norm)) lanUrls.push(norm);
      }
      const tunnelUrl = normalizeBaseUrl(u.searchParams.get("tunnel") ?? "") ?? undefined;
      const preferredBaseUrl = lanUrls[0] ?? tunnelUrl;
      return {
        code,
        ...(hostId !== undefined ? { hostId } : {}),
        ...(hostName !== undefined ? { hostName } : {}),
        lanUrls,
        ...(tunnelUrl !== undefined ? { tunnelUrl } : {}),
        ...(preferredBaseUrl !== undefined ? { preferredBaseUrl } : {}),
      };
    } catch {
      return null;
    }
  }

  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    try {
      const u = new URL(trimmed);
      const match = /(?:^#|&)pair=([0-9A-Za-z-]{4,16})(?:&|$)/.exec(u.hash);
      if (!match?.[1]) return null;
      const code = formatPairingCode(match[1]);
      if (code.replace("-", "").length !== 8) return null;
      const origin = normalizeBaseUrl(u.origin);
      if (!origin) return null;
      const isTunnel = u.hostname.endsWith(".trycloudflare.com");
      return {
        code,
        lanUrls: isTunnel ? [] : [origin],
        ...(isTunnel ? { tunnelUrl: origin } : {}),
        preferredBaseUrl: origin,
      };
    } catch {
      return null;
    }
  }

  const formatted = formatPairingCode(trimmed);
  if (formatted.replace("-", "").length === 8 && /^[0-9A-Za-z-\s]+$/.test(trimmed)) {
    return {
      code: formatted,
      lanUrls: [],
    };
  }

  return null;
}
