import assert from "node:assert/strict";
import test from "node:test";
import { formatPairingCode, normalizeBaseUrl, parsePairingInput } from "./qrPayload.ts";

test("formatPairingCode normalizes Crockford typos and splits groups of four", () => {
  assert.equal(formatPairingCode("oil2-ab34"), "0112-AB34");
  assert.equal(formatPairingCode("k7qm4zp2"), "K7QM-4ZP2");
});

test("parsePairingInput decodes octo://pair URI with spaces, lan, and tunnel", () => {
  const parsed = parsePairingInput(
    "octo://pair?code=K7QM4ZP2&id=host_abc123&name=My%20MacBook%20Pro&lan=http%3A%2F%2F192.168.1.42%3A8799&tunnel=https%3A%2F%2Ffoo.trycloudflare.com",
  );
  assert.deepEqual(parsed, {
    code: "K7QM-4ZP2",
    hostId: "host_abc123",
    hostName: "My MacBook Pro",
    lanUrls: ["http://192.168.1.42:8799"],
    tunnelUrl: "https://foo.trycloudflare.com",
    preferredBaseUrl: "http://192.168.1.42:8799",
  });
});

test("parsePairingInput decodes web fragment pairing links", () => {
  const tunnel = parsePairingInput("https://brave-otter.trycloudflare.com/#pair=K7QM4ZP2");
  assert.deepEqual(tunnel, {
    code: "K7QM-4ZP2",
    lanUrls: [],
    tunnelUrl: "https://brave-otter.trycloudflare.com",
    preferredBaseUrl: "https://brave-otter.trycloudflare.com",
  });

  const lan = parsePairingInput("http://192.168.1.15:8799/#pair=K7QM-4ZP2");
  assert.deepEqual(lan, {
    code: "K7QM-4ZP2",
    lanUrls: ["http://192.168.1.15:8799"],
    preferredBaseUrl: "http://192.168.1.15:8799",
  });
});

test("parsePairingInput rejects invalid URIs and normalizes base URLs", () => {
  assert.equal(parsePairingInput("octo://pair?code=short"), null);
  assert.equal(parsePairingInput("ftp://192.168.1.1/#pair=K7QM4ZP2"), null);
  assert.equal(normalizeBaseUrl("http://192.168.1.10:8799/v1/projects"), "http://192.168.1.10:8799");
  assert.equal(normalizeBaseUrl("not-a-url"), null);
});
