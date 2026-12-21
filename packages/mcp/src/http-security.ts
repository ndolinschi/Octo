import { createHash, timingSafeEqual } from "node:crypto";

import type { NextFunction, Request, Response } from "express";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase();
  return LOOPBACK_HOSTS.has(h) || h === "127.0.0.1";
}

export function parseAllowedHostsEnv(): string[] | undefined {
  const raw = process.env.OCTO_MCP_ALLOWED_HOSTS?.trim();
  if (!raw) {
    return undefined;
  }
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function loopbackAllowedHostnames(): string[] {
  return ["127.0.0.1", "localhost", "[::1]"];
}

export function assertAuthForNonLoopbackBind(host: string, authToken?: string): void {
  if (isLoopbackHost(host)) {
    return;
  }
  const token = authToken?.trim() || process.env.OCTO_MCP_AUTH_TOKEN?.trim();
  if (!token) {
    throw new Error(`Binding to ${host} requires OCTO_MCP_AUTH_TOKEN`);
  }
}

/** @deprecated Use {@link assertAuthForNonLoopbackBind} */
export function requireAuthTokenForBind(host: string): void {
  assertAuthForNonLoopbackBind(host);
}

function authTokenDigest(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

export function verifyBearerAuth(header: string | string[] | undefined, expectedToken: string): boolean {
  const raw = Array.isArray(header) ? header[0] : header;
  if (!raw?.startsWith("Bearer ")) {
    return false;
  }
  const provided = raw.slice("Bearer ".length).trim();
  if (!provided) {
    return false;
  }
  const a = authTokenDigest(provided);
  const b = authTokenDigest(expectedToken);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createBearerAuthMiddleware(expectedToken: string | undefined) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!expectedToken) {
      next();
      return;
    }
    if (!verifyBearerAuth(req.headers.authorization, expectedToken)) {
      res.status(401).json({
        jsonrpc: "2.0",
        error: { code: -32001, message: "Unauthorized" },
        id: null,
      });
      return;
    }
    next();
  };
}

function parseOriginUrl(origin: string): URL | null {
  try {
    const url = new URL(origin);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return null;
    }
    return url;
  } catch {
    return null;
  }
}

function parseOriginHost(origin: string): string | null {
  return parseOriginUrl(origin)?.hostname.toLowerCase() ?? null;
}

export function createOriginGuardMiddleware(host: string, port: number, extraAllowed?: string[]) {
  const allowedOrigins = new Set<string>();
  if (isLoopbackHost(host)) {
    for (const h of ["127.0.0.1", "localhost", "[::1]", "::1"]) {
      allowedOrigins.add(`http://${h}:${port}`);
      allowedOrigins.add(`http://${h}`);
    }
  }
  const fromEnv = process.env.OCTO_MCP_ALLOWED_ORIGINS?.split(",").map((s) => s.trim()) ?? [];
  for (const o of [...fromEnv, ...(extraAllowed ?? [])]) {
    if (o) {
      allowedOrigins.add(o);
    }
  }

  return (req: Request, res: Response, next: NextFunction): void => {
    const origin = req.headers.origin;
    if (!origin || typeof origin !== "string") {
      next();
      return;
    }
    if (allowedOrigins.has(origin)) {
      next();
      return;
    }
    const oh = parseOriginHost(origin);
    if (oh && isLoopbackHost(host) && isLoopbackHost(oh)) {
      next();
      return;
    }
    res.status(403).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Forbidden origin" },
      id: null,
    });
  };
}

export function readMaxSessions(): number {
  const raw = process.env.OCTO_MCP_MAX_SESSIONS;
  if (!raw) {
    return 64;
  }
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : 64;
}

export function readSessionIdleMs(): number {
  const raw = process.env.OCTO_MCP_SESSION_IDLE_MS;
  if (!raw) {
    return 30 * 60 * 1000;
  }
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : 30 * 60 * 1000;
}
