#!/usr/bin/env node
// Packages examples/plugins/turn-auditor/ (plugin.json, backend/, frontend/) into a reproducible .zip archive
// without any external npm dependencies.
// Usage: node scripts/pack-sample-plugin.mjs [--out <path>]
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pluginDir = path.join(root, "examples", "plugins", "turn-auditor");

// Deterministic MS-DOS timestamp (2026-01-01 00:00:00) for reproducible builds.
const DOS_TIME = 0;
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;
const UTF8_FLAG = 0x0800;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function parseArgs(argv) {
  let outPath = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--out") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("--out requires a destination file path");
      }
      outPath = path.resolve(process.cwd(), next);
      i += 1;
    } else if (arg.startsWith("--out=")) {
      const val = arg.slice("--out=".length);
      if (!val) {
        throw new Error("--out= requires a non-empty destination file path");
      }
      outPath = path.resolve(process.cwd(), val);
    } else if (arg === "-h" || arg === "--help") {
      console.log("Usage: node scripts/pack-sample-plugin.mjs [--out <path>]");
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { outPath };
}

function shouldSkipName(name) {
  if (name.startsWith(".")) return true;
  if (name === "dist" || name === "node_modules" || name === "tests") return true;
  if (/\.test\.(m?js|cjs|ts|tsx)$/i.test(name)) return true;
  return false;
}

function collectFiles(absDir, relPrefix, out) {
  const names = readdirSync(absDir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const name of names) {
    if (shouldSkipName(name)) continue;
    const absPath = path.join(absDir, name);
    const relPath = relPrefix ? `${relPrefix}/${name}` : name;
    const st = lstatSync(absPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symbolic link inside plugin archive: ${relPath}`);
    }
    if (st.isDirectory()) {
      collectFiles(absPath, relPath, out);
    } else if (st.isFile()) {
      const isExec = relPath.startsWith("backend/") && (st.mode & 0o100) !== 0;
      const unixMode = isExec ? 0o100755 : 0o100644;
      out.push({ absPath, relPath, unixMode });
    }
  }
}

function buildZip(files) {
  const localParts = [];
  const centralParts = [];
  const summary = [];
  let offset = 0;

  for (const file of files) {
    const raw = readFileSync(file.absPath);
    const deflated = deflateRawSync(raw, { level: 9 });
    const useDeflate = deflated.length < raw.length;
    const payload = useDeflate ? deflated : raw;
    const method = useDeflate ? 8 : 0;
    const checksum = crc32(raw);
    const nameBuf = Buffer.from(file.relPath, "utf8");

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed to extract (2.0)
    localHeader.writeUInt16LE(UTF8_FLAG, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(DOS_TIME, 10);
    localHeader.writeUInt16LE(DOS_DATE, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra field length

    const localOffset = offset;
    localParts.push(localHeader, nameBuf, payload);
    offset += localHeader.length + nameBuf.length + payload.length;

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE((3 << 8) | 20, 4); // Unix + PKZIP 2.0
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(UTF8_FLAG, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(DOS_TIME, 12);
    centralHeader.writeUInt16LE(DOS_DATE, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra field length
    centralHeader.writeUInt16LE(0, 32); // file comment length
    centralHeader.writeUInt16LE(0, 34); // disk number start
    centralHeader.writeUInt16LE(0, 36); // internal file attributes
    centralHeader.writeUInt32LE(((file.unixMode & 0xffff) << 16) >>> 0, 38);
    centralHeader.writeUInt32LE(localOffset, 42);

    centralParts.push(centralHeader, nameBuf);

    summary.push({
      name: file.relPath,
      method: method === 8 ? "deflate" : "store",
      rawBytes: raw.length,
      packedBytes: payload.length,
      crc32: checksum.toString(16).padStart(8, "0"),
    });
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // central dir start disk
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return {
    zipBuffer: Buffer.concat([...localParts, centralDir, eocd]),
    summary,
  };
}

function main() {
  const { outPath: cliOutPath } = parseArgs(process.argv.slice(2));
  const manifestPath = path.join(pluginDir, "plugin.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const version = typeof manifest.version === "string" && manifest.version.length > 0 ? manifest.version : "1.0.0";
  const destPath = cliOutPath ?? path.join(pluginDir, "dist", `turn-auditor-${version}.zip`);

  const files = [{ absPath: manifestPath, relPath: "plugin.json", unixMode: 0o100644 }];
  for (const dirName of ["backend", "frontend"]) {
    const absSubdir = path.join(pluginDir, dirName);
    collectFiles(absSubdir, dirName, files);
  }
  files.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));

  const { zipBuffer, summary } = buildZip(files);
  mkdirSync(path.dirname(destPath), { recursive: true });
  writeFileSync(destPath, zipBuffer);

  const relDest = path.relative(root, destPath) || destPath;
  console.log(`Packed ${manifest.id}@${version} -> ${relDest} (${zipBuffer.length} bytes, ${summary.length} entries):`);
  for (const item of summary) {
    console.log(`  - ${item.name} (${item.method}: ${item.rawBytes} -> ${item.packedBytes} bytes, crc32=${item.crc32})`);
  }
}

main();
