import { readLimitedText, ResponseTooLargeError } from "./read-limited-body.js";

function isLinkLocalOrMetadataHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (h.startsWith("fe80:")) {
    return true;
  }
  const v4 = h.split(".").map((p) => Number.parseInt(p, 10));
  if (v4.length === 4 && v4.every((n) => Number.isFinite(n)) && v4[0] === 169 && v4[1] === 254) {
    return true;
  }
  return false;
}

export function validateRouterBaseUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid OCTO_ROUTER_URL: ${raw}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`OCTO_ROUTER_URL must use http or https, got ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("OCTO_ROUTER_URL must not include embedded credentials");
  }
  const host = parsed.hostname;
  if (isLinkLocalOrMetadataHost(host)) {
    throw new Error(`OCTO_ROUTER_URL host ${host} is not allowed (link-local/metadata)`);
  }
  return parsed.toString().replace(/\/$/, "");
}

const FETCH_TIMEOUT_MS = 10_000;

export class RouterClient {
  readonly baseUrl: string;

  constructor(
    routerUrl: string,
    readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.baseUrl = validateRouterBaseUrl(routerUrl);
  }

  private url(path: string): string {
    return `${this.baseUrl.replace(/\/$/, "")}${path}`;
  }

  private async request(method: string, path: string, body?: unknown): Promise<globalThis.Response> {
    try {
      const init: RequestInit = {
        method,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        redirect: "error",
      };
      if (body !== undefined) {
        init.headers = { "content-type": "application/json" };
        init.body = JSON.stringify(body);
      }
      return await this.fetchImpl(this.url(path), init);
    } catch (e) {
      throw new RouterNetworkError(e);
    }
  }

  async postJson<T>(path: string, body: unknown): Promise<T> {
    const res = await this.request("POST", path, body);
    return this.parseJsonResponse<T>(res);
  }

  async getJson<T>(path: string): Promise<T> {
    const res = await this.request("GET", path);
    return this.parseJsonResponse<T>(res);
  }

  private async parseJsonResponse<T>(res: globalThis.Response): Promise<T> {
    let text: string;
    try {
      text = await readLimitedText(res);
    } catch (e) {
      if (e instanceof ResponseTooLargeError) {
        process.stderr.write(`Router response too large: ${e.bytes} bytes\n`);
        throw new RouterHttpError(res.status, "[body omitted: too large]");
      }
      throw e;
    }
    if (!res.ok) {
      process.stderr.write(`Router HTTP ${res.status}: ${text.slice(0, 4096)}\n`);
      throw new RouterHttpError(res.status, text);
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      process.stderr.write(`Router returned invalid JSON (HTTP ${res.status}): ${text.slice(0, 512)}\n`);
      throw new RouterHttpError(502, text);
    }
  }
}

export class RouterHttpError extends Error {
  readonly sanitized: string;

  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`Octo router HTTP ${status}`);
    this.name = "RouterHttpError";
    this.sanitized = `Octo router HTTP ${status}`;
  }

  get isNotFound(): boolean {
    return this.status === 404;
  }
}

export class RouterNetworkError extends Error {
  constructor(cause: unknown) {
    const msg = cause instanceof Error ? cause.message : String(cause);
    super(`Octo router network error: ${msg}`);
    this.name = "RouterNetworkError";
    if (cause instanceof Error) {
      this.cause = cause;
    }
  }
}

export function isRouterFallbackError(e: unknown): boolean {
  if (e instanceof RouterNetworkError) {
    return true;
  }
  if (e instanceof RouterHttpError) {
    return e.isNotFound || e.status >= 500;
  }
  return false;
}
