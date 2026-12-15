// Vite plugin `octo:web-pregzip`: compresses built `dist/assets/*.{js,css}` into `.gz` files (level 9) and removes
// the raw copies so `apps/web/dist` bundled as `Octo.app/Contents/Resources/web-client` stays compact (~3 MiB
// instead of ~11+ MiB) and the harness serves pre-compressed assets over remote tunnels.
// `index.html`, webmanifest, icons, fonts, and SVGs remain uncompressed (so CSP checks and `WebClientStatus` stay green).
import { readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";

const COMPRESS_EXT_RE = /\.(?:js|css)$/;

/** Pre-gzips all `.js` and `.css` files directly under `assetsDir`, deleting the raw originals. */
export function preGzipAssets(assetsDir) {
  let count = 0;
  let rawBytes = 0;
  let gzBytes = 0;
  for (const entry of readdirSync(assetsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !COMPRESS_EXT_RE.test(entry.name)) continue;
    const file = path.join(assetsDir, entry.name);
    const raw = readFileSync(file);
    const gz = gzipSync(raw, { level: 9 });
    writeFileSync(`${file}.gz`, gz);
    unlinkSync(file);
    count++;
    rawBytes += raw.length;
    gzBytes += gz.length;
  }
  return { count, rawBytes, gzBytes };
}

export function webPreGzip() {
  return {
    name: "octo:web-pregzip",
    apply: "build",
    writeBundle(options) {
      const outDir = options.dir;
      if (!outDir) return;
      preGzipAssets(path.join(outDir, "assets"));
    },
  };
}
