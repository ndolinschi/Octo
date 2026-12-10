import { BridgeError, type PluginEventEnvelope } from "@octo/agent-client";
import assert from "node:assert/strict";
import test from "node:test";
import { createDemoExtensions } from "./extensions";

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let i = 0; i < 8; i += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

async function deflateRawBytes(bytes: Uint8Array): Promise<Uint8Array> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const stream = new Blob([copy]).stream().pipeThrough(new CompressionStream("deflate-raw"));
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}

async function buildZip(files: readonly { name: string; content: string }[], compress = false): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBytes = enc.encode(file.name);
    const data = enc.encode(file.content);
    const crc = crc32(data);
    const method = compress ? 8 : 0;
    const payload = compress ? await deflateRawBytes(data) : data;

    const local = new Uint8Array(30 + nameBytes.length + payload.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0, true);
    lv.setUint16(8, method, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, payload.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(payload, 30 + nameBytes.length);
    localParts.push(local);

    const cd = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, method, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, payload.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);
    cdParts.push(cd);

    offset += local.length;
  }

  const cdSize = cdParts.reduce((sum, p) => sum + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  const total = offset + cdSize + eocd.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of [...localParts, ...cdParts, eocd]) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

test("createDemoExtensions seeds disabled demo extension and supports full lifecycle + zip install", async () => {
  const api = createDemoExtensions(true, () => Promise.resolve());
  const events: PluginEventEnvelope[] = [];
  const unsub = api.subscribeEvents((env) => events.push(env));

  try {
    const initial = await api.list();
    assert.equal(initial.length, 1);
    assert.equal(initial[0]?.id, "octo.turn-auditor");
    assert.equal(initial[0]?.enabled, false);

    const enabled = await api.enable("octo.turn-auditor");
    assert.equal(enabled.status, "active");
    assert.equal(enabled.enabled, true);

    const js = await api.fetchAssetText("octo.turn-auditor", "frontend/index.js");
    assert.match(js, /export function activate/);

    const zip = await buildZip([
      {
        name: "plugin.json",
        content: JSON.stringify({
          apiVersion: "octo.plugin/v1",
          id: "octo.custom-zip",
          name: "Custom Zip",
          version: "1.2.3",
          permissions: ["ui:slots", "config:read", "config:write", "events:emit"],
          backend: {
            runtime: "process",
            command: "node",
            args: ["backend/index.mjs"],
            configSchema: "backend/config.schema.json",
            defaults: { greeting: "hello" },
          },
          frontend: {
            entry: "frontend/index.js",
            styles: ["frontend/style.css"],
            slots: ["sidebar.section"],
          },
        }),
      },
      {
        name: "backend/config.schema.json",
        content: JSON.stringify({
          type: "object",
          properties: {
            greeting: { type: "string", title: "Greeting" },
          },
        }),
      },
      {
        name: "frontend/index.js",
        content: "export function activate() {}",
      },
      {
        name: "frontend/style.css",
        content: ".custom { color: var(--octo-fg); }",
      },
    ]);

    const installed = await api.installZip(zip, { enable: true });
    assert.equal(installed.id, "octo.custom-zip");
    assert.equal(installed.status, "active");
    assert.deepEqual(installed.config, { greeting: "hello" });

    const cfg = await api.getConfig("octo.custom-zip");
    assert.deepEqual(cfg.config, { greeting: "hello" });
    assert.ok(cfg.schema);

    const updated = await api.setConfig("octo.custom-zip", { greeting: "world" });
    assert.deepEqual(updated.config, { greeting: "world" });

    const emitted = await api.emitEvent("octo.custom-zip", { type: "ext.octo.custom-zip.ping", payload: { ok: true } });
    assert.equal(emitted.type, "ext.octo.custom-zip.ping");

    const disabled = await api.disable("octo.custom-zip");
    assert.equal(disabled.status, "disabled");

    const removed = await api.uninstall("octo.custom-zip");
    assert.deepEqual(removed, { deleted: true, id: "octo.custom-zip" });

    assert.ok(events.some((e) => e.type === "plugin.activated"));
    assert.ok(events.some((e) => e.type === "plugin.installed"));
    assert.ok(events.some((e) => e.type === "plugin.config.updated"));
    assert.ok(events.some((e) => e.type === "ext.octo.custom-zip.ping"));
    assert.ok(events.some((e) => e.type === "plugin.deactivated"));
    assert.ok(events.some((e) => e.type === "plugin.uninstalled"));
  } finally {
    unsub();
  }
});

test("createDemoExtensions unpacks deflate-compressed zip archives", async () => {
  const api = createDemoExtensions(false, () => Promise.resolve());
  const zip = await buildZip(
    [
      {
        name: "plugin.json",
        content: JSON.stringify({
          apiVersion: "octo.plugin/v1",
          id: "octo.deflated",
          name: "Deflated Plugin",
          version: "0.1.0",
          permissions: ["ui:slots"],
          frontend: { entry: "frontend/index.js", styles: ["frontend/style.css"], slots: ["header.actions"] },
        }),
      },
      { name: "frontend/index.js", content: "export function activate() {}" },
      { name: "frontend/style.css", content: ".deflated { opacity: 1; }" },
    ],
    true,
  );
  const installed = await api.installZip(zip, { enable: true });
  assert.equal(installed.id, "octo.deflated");
  assert.equal(await api.fetchAssetText("octo.deflated", "frontend/style.css"), ".deflated { opacity: 1; }");
});

test("createDemoExtensions rejects path traversal and honors pluginsOn=false", async () => {
  const api = createDemoExtensions(false, () => Promise.resolve());
  assert.deepEqual(await api.list(), []);

  const badZip = await buildZip([{ name: "../escape.txt", content: "bad" }]);
  await assert.rejects(api.installZip(badZip), (err: unknown) => err instanceof Error && err.message.includes("unsafe path"));
});

test("createDemoExtensions defaults installZip enable to false, validates configSchema JSON, and bounds-checks zip data", async () => {
  const api = createDemoExtensions(false, () => Promise.resolve());
  const events: PluginEventEnvelope[] = [];
  const unsub = api.subscribeEvents((env) => events.push(env));

  try {
    const zip = await buildZip([
      {
        name: "plugin.json",
        content: JSON.stringify({
          apiVersion: "octo.plugin/v1",
          id: "octo.default-disabled",
          name: "Default Disabled",
          version: "1.0.0",
          permissions: [],
        }),
      },
    ]);
    const rec = await api.installZip(zip);
    assert.equal(rec.enabled, false);
    assert.equal(rec.status, "installed");
    assert.deepEqual(
      events.map((e) => e.type),
      ["plugin.installed"],
    );

    const badSchemaZip = await buildZip([
      {
        name: "plugin.json",
        content: JSON.stringify({
          apiVersion: "octo.plugin/v1",
          id: "octo.bad-schema",
          name: "Bad Schema",
          version: "1.0.0",
          permissions: [],
          backend: { runtime: "process", command: "node", configSchema: "backend/config.schema.json" },
        }),
      },
      { name: "backend/config.schema.json", content: "{ not valid json" },
    ]);
    await assert.rejects(api.installZip(badSchemaZip), (err: unknown) => err instanceof BridgeError && err.status === 400 && err.code === "manifest_invalid");

    // Corrupt compressedSize in central directory header so dataStart + compressedSize exceeds byteLength.
    const validForCorrupt = await buildZip([{ name: "plugin.json", content: "{}" }]);
    const view = new DataView(validForCorrupt.buffer, validForCorrupt.byteOffset, validForCorrupt.byteLength);
    // EOCD is the last 22 bytes; cdOffset is stored at EOCD + 16.
    const cdOffset = view.getUint32(validForCorrupt.byteLength - 6, true);
    view.setUint32(cdOffset + 20, validForCorrupt.byteLength + 500, true);
    await assert.rejects(api.installZip(validForCorrupt), (err: unknown) => err instanceof BridgeError && err.status === 400 && err.code === "zip_invalid");
  } finally {
    unsub();
  }
});
