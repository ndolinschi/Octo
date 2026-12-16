import { invokeNative, isTauri } from "../native/ipc";

export type NativeProxyResponse = {
  status: number;
  headers: [string, string][];
  bodyBase64: string;
};

export type NativeInvokeFn = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

export type NativeFetchOptions = {
  tauri?: boolean;
  invoke?: NativeInvokeFn;
  fallbackFetch?: typeof fetch;
  onAuthError?: (code: string) => void;
};

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    const slice = bytes.subarray(i, i + chunk);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  if (!b64) return new Uint8Array(0);
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function normalizeHeaders(init?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!init) return out;
  if (init instanceof Headers) {
    init.forEach((v, k) => {
      out[k] = v;
    });
    return out;
  }
  if (Array.isArray(init)) {
    for (const [k, v] of init) {
      out[k] = v;
    }
    return out;
  }
  for (const [k, v] of Object.entries(init)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

async function encodeBody(body: BodyInit | null | undefined): Promise<string | null> {
  if (body === undefined || body === null) return null;
  if (typeof body === "string") return bytesToBase64(new TextEncoder().encode(body));
  if (body instanceof Uint8Array) return bytesToBase64(body);
  if (body instanceof ArrayBuffer) return bytesToBase64(new Uint8Array(body));
  if (ArrayBuffer.isView(body)) return bytesToBase64(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
  if (typeof Blob !== "undefined" && body instanceof Blob) {
    return bytesToBase64(new Uint8Array(await body.arrayBuffer()));
  }
  if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) {
    return bytesToBase64(new TextEncoder().encode(body.toString()));
  }
  return bytesToBase64(new Uint8Array(await new Response(body).arrayBuffer()));
}

const AUTH_EXPIRED_CODES = new Set(["device_not_paired", "device_expired"]);

async function inspectAuthError(res: Response, onAuthError?: (code: string) => void): Promise<void> {
  if (res.status !== 401 || !onAuthError) return;
  try {
    const body = (await res.clone().json()) as { error?: { code?: unknown } };
    const code = typeof body.error?.code === "string" ? body.error.code : undefined;
    if (code && AUTH_EXPIRED_CODES.has(code)) onAuthError(code);
  } catch {
    // Not JSON 401; ignore.
  }
}

export function createNativeFetch(opts: NativeFetchOptions = {}): (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> {
  const allowedOrigins = new Set<string>();
  const invoke = opts.invoke ?? invokeNative;
  const fallback = opts.fallbackFetch ?? ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init));

  return async (input, init) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    const useTauri = opts.tauri ?? isTauri();
    if (!useTauri) {
      const res = await fallback(input, init);
      await inspectAuthError(res, opts.onAuthError);
      return res;
    }

    const origin = new URL(rawUrl).origin;
    if (!allowedOrigins.has(origin)) {
      await invoke<string>("octo_allow_origin", { origin });
      allowedOrigins.add(origin);
    }

    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const baseHeaders = input instanceof Request ? normalizeHeaders(input.headers) : {};
    const headers = { ...baseHeaders, ...normalizeHeaders(init?.headers) };
    const bodyBase64 = await encodeBody(init?.body);

    const requestPromise = invoke<NativeProxyResponse>("octo_http_request", {
      request: {
        method,
        url: rawUrl,
        headers,
        bodyBase64,
      },
    });

    const proxyResp = await new Promise<NativeProxyResponse>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }
      const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
      signal?.addEventListener("abort", onAbort, { once: true });
      requestPromise.then(
        (res) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(res);
        },
        (err: unknown) => {
          signal?.removeEventListener("abort", onAbort);
          reject(err instanceof Error ? err : new Error(String(err)));
        },
      );
    });

    const responseHeaders = new Headers();
    for (const [k, v] of proxyResp.headers) {
      try {
        responseHeaders.append(k, v);
      } catch {
        // Ignore invalid header names if any.
      }
    }
    const bytes = base64ToBytes(proxyResp.bodyBase64);
    const nullBodyStatus = proxyResp.status === 204 || proxyResp.status === 205 || proxyResp.status === 304;
    const res = new Response(nullBodyStatus ? null : (bytes as unknown as BodyInit), {
      status: proxyResp.status,
      headers: responseHeaders,
    });
    await inspectAuthError(res, opts.onAuthError);
    return res;
  };
}
