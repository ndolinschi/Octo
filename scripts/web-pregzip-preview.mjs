// Vite preview: serve pre-gzipped dist assets the way apps/harness/internal/remoteaccess/static.go does.
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";

/**
 * @param {string} distDir Absolute path to `apps/web/dist`.
 * @returns {import("vite").Plugin}
 */
export function webPreGzipPreview(distDir) {
  const root = path.resolve(distDir);
  let realRoot;
  try {
    realRoot = realpathSync(root);
  } catch {
    realRoot = root;
  }

  /**
   * @param {string} urlPath Pathname (no query).
   * @returns {{ skip: true } | { err: number } | { plain: string; gz: string }}
   */
  function resolveAsset(urlPath) {
    let rel;
    try {
      rel = decodeURIComponent(urlPath);
    } catch {
      return { err: 400 };
    }
    if (rel.includes("\0")) return { err: 400 };
    if (!rel.startsWith("/assets/")) return { skip: true };
    const plain = path.resolve(root, `.${rel}`);
    if (plain !== root && !plain.startsWith(`${root}${path.sep}`)) return { err: 403 };
    if (!/\.(js|css)$/.test(rel)) return { err: 404 };
    return { plain, gz: `${plain}.gz` };
  }

  /** @param {string} candidate */
  function isSafeRegularFile(candidate) {
    if (!existsSync(candidate)) return false;
    const st = lstatSync(candidate);
    if (!st.isFile()) return false;
    let real;
    try {
      real = realpathSync(candidate);
    } catch {
      return false;
    }
    return real === realRoot || real.startsWith(`${realRoot}${path.sep}`);
  }

  return {
    name: "octo:serve-pregzip-preview",
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => {
        const urlPath = (req.url ?? "").split("?")[0];
        const resolved = resolveAsset(urlPath);
        if ("skip" in resolved) return next();
        if ("err" in resolved) {
          res.statusCode = resolved.err;
          res.end();
          return;
        }
        const { plain, gz } = resolved;
        if (isSafeRegularFile(plain)) return next();
        if (!isSafeRegularFile(gz)) return next();
        let raw;
        try {
          raw = readFileSync(gz);
        } catch {
          res.statusCode = 404;
          res.end();
          return;
        }
        const ct = urlPath.endsWith(".css") ? "text/css; charset=utf-8" : "application/javascript; charset=utf-8";
        const ae = req.headers["accept-encoding"];
        const sendGzip = typeof ae === "string" && ae.includes("gzip");
        res.setHeader("Vary", "Accept-Encoding");
        res.setHeader("Content-Type", ct);
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        if (sendGzip) res.setHeader("Content-Encoding", "gzip");
        res.statusCode = 200;
        res.end(sendGzip ? raw : gunzipSync(raw));
      });
    },
  };
}