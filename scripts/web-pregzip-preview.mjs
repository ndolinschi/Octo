// Vite preview: serve pre-gzipped dist assets the way apps/harness/internal/remoteaccess/static.go does.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";

/**
 * @param {string} distDir Absolute path to `apps/web/dist`.
 * @returns {import("vite").Plugin}
 */
export function webPreGzipPreview(distDir) {
  return {
    name: "octo:serve-pregzip-preview",
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = (req.url ?? "").split("?")[0];
        if (!url.startsWith("/assets/") || !/\.(js|css)$/.test(url)) return next();
        const plain = path.join(distDir, url);
        if (existsSync(plain)) return next();
        const gz = `${plain}.gz`;
        if (!existsSync(gz)) return next();
        const ct = url.endsWith(".css") ? "text/css; charset=utf-8" : "application/javascript; charset=utf-8";
        res.setHeader("Content-Type", ct);
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        const raw = readFileSync(gz);
        const ae = req.headers["accept-encoding"];
        if (typeof ae === "string" && ae.includes("gzip")) {
          res.setHeader("Content-Encoding", "gzip");
          res.end(raw);
          return;
        }
        res.end(gunzipSync(raw));
      });
    },
  };
}