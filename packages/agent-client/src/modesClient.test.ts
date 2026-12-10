import assert from "node:assert/strict";
import test from "node:test";
import { createHttpBridge } from "./client";
import { sessionBridge } from "./sessionBridge";
import { applyEvent, emptyProjectState, withSessions } from "./state";
import type { ProjectSession } from "./typesSessions";

function jsonRes(body: unknown, status = 200, headers: Record<string, string> = {}) {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (body === undefined ? "" : JSON.stringify(body)),
    headers: { get: (n: string) => lower[n.toLowerCase()] ?? null },
  };
}

test("modesClient CRUD and exportZip call /v1/modes endpoints and extract zip bytes + filename", async () => {
  const calls: { method: string; url: string; body?: string }[] = [];
  const sampleMod = {
    id: "reviewer",
    name: "Reviewer",
    description: "Read-only code review mode",
    baseMode: "plan" as const,
    systemPrompt: "Review carefully.",
    toolPolicy: {
      allow: [{ toolKind: "read" as const }],
      deny: [{ toolKind: "write" as const }, { toolKind: "edit" as const }],
    },
  };

  const bridge = createHttpBridge({
    baseUrl: "http://127.0.0.1:8790",
    token: "tok_test",
    fetch: async (url, init) => {
      calls.push({ method: init?.method ?? "GET", url, ...(init?.body !== undefined ? { body: init.body } : {}) });
      if (url.endsWith("/v1/modes") && init?.method === "GET") {
        return jsonRes({ modes: [sampleMod], pluginModes: [{ ...sampleMod, id: "docs", name: "Docs", pluginId: "octo.mods-pack" }] });
      }
      if (url.endsWith("/v1/modes") && init?.method === "POST") {
        return jsonRes({ mode: sampleMod }, 201);
      }
      if (url.endsWith("/v1/modes/reviewer") && init?.method === "PUT") {
        return jsonRes({ mode: { ...sampleMod, name: "Reviewer v2" } });
      }
      if (url.endsWith("/v1/modes/reviewer") && init?.method === "DELETE") {
        return jsonRes({ deleted: true, id: "reviewer" });
      }
      throw new Error(`unexpected ${init?.method} ${url}`);
    },
    fetchBinary: async (url, init) => {
      calls.push({ method: init?.method ?? "GET", url });
      const zipBytes = new Uint8Array([0x50, 0x4b, 0x05, 0x06]).buffer;
      return {
        ok: true,
        status: 200,
        text: async () => "",
        arrayBuffer: async () => zipBytes,
        headers: {
          get: (n: string) => {
            if (n.toLowerCase() === "content-type") return "application/zip";
            if (n.toLowerCase() === "content-disposition") return 'attachment; filename="octo-mod-reviewer.zip"';
            return null;
          },
        },
      };
    },
  });

  const listed = await bridge.modes.list();
  assert.equal(listed.modes.length, 1);
  assert.equal(listed.pluginModes.length, 1);
  assert.equal(listed.pluginModes[0]?.pluginId, "octo.mods-pack");

  const created = await bridge.modes.create(sampleMod);
  assert.equal(created.id, "reviewer");

  const updated = await bridge.modes.update("reviewer", { ...sampleMod, name: "Reviewer v2" });
  assert.equal(updated.name, "Reviewer v2");

  const exported = await bridge.modes.exportZip("reviewer");
  assert.equal(exported.filename, "octo-mod-reviewer.zip");
  assert.equal(exported.type, "application/zip");
  assert.equal(exported.data.byteLength, 4);

  const removed = await bridge.modes.remove("reviewer");
  assert.deepEqual(removed, { deleted: true, id: "reviewer" });
  assert.equal(calls.length, 5);
});

test("session modes, plan approve next_mode, extensions.reportError, and sessionBridge scoping", async () => {
  const calls: { method: string; url: string; body?: unknown }[] = [];
  const bridge = createHttpBridge({
    baseUrl: "http://127.0.0.1:8790",
    fetch: async (url, init) => {
      const parsed: unknown = init?.body ? JSON.parse(init.body) : undefined;
      calls.push({ method: init?.method ?? "GET", url, body: parsed });
      if (url.endsWith("/v1/projects/p1/sessions/s2/modes")) {
        return jsonRes({
          current_mode: "plan",
          enforcement: "native",
          modes: [{ id: "plan", label: "Plan", group: "builtin", source: "acp", enforcement: "native" }],
        });
      }
      if (url.endsWith("/v1/projects/p1/sessions/s2/mode")) {
        return jsonRes({ current_mode: "bypass", enforcement: "octo" });
      }
      if (url.endsWith("/v1/projects/p1/plans/pl_1/approve")) {
        return jsonRes({
          plan: { id: "pl_1", turn_id: 3, text: "# Plan", status: "approved", created_at: "2026-12-10T00:00:00Z", approved_at: "2026-12-10T00:01:00Z" },
          mode: "accept_edits",
        });
      }
      if (url.endsWith("/v1/extensions/bad.plugin/error")) {
        return jsonRes({
          extension: {
            id: "bad.plugin",
            name: "Bad",
            version: "1.0.0",
            apiVersion: "octo.plugin/v1",
            status: "error",
            enabled: false,
            permissions: [],
            manifest: { apiVersion: "octo.plugin/v1", id: "bad.plugin", name: "Bad", version: "1.0.0", permissions: [] },
            config: {},
            installedAt: "2026-12-10T00:00:00Z",
            updatedAt: "2026-12-10T00:00:00Z",
            lastError: "Missing ui:slots",
            validationErrors: ["Missing ui:slots"],
          },
        });
      }
      throw new Error(`unexpected ${init?.method} ${url}`);
    },
  });

  const scoped = sessionBridge(bridge, "s2");
  const modes = await scoped.getModes?.("p1");
  assert.equal(modes?.current_mode, "plan");
  assert.equal(modes?.enforcement, "native");

  const switched = await scoped.setMode?.("p1", { mode: "bypass", confirmed: true });
  assert.equal(switched?.current_mode, "bypass");
  assert.deepEqual(calls[1]?.body, { mode: "bypass", confirmed: true });

  const approved = await bridge.approvePlan?.("p1", "pl_1", { next_mode: "accept_edits" });
  assert.equal(approved?.mode, "accept_edits");
  assert.deepEqual(calls[2]?.body, { next_mode: "accept_edits" });

  const reported = await bridge.extensions.reportError?.("bad.plugin", { error: "Missing ui:slots", validationErrors: ["Missing ui:slots"] });
  assert.equal(reported?.status, "error");
  assert.deepEqual(reported?.validationErrors, ["Missing ui:slots"]);
});

test("state reducer applies session.mode_updated to matching session", () => {
  const session: ProjectSession = {
    id: "ses_1",
    kind: "main",
    title: "Main",
    state: "idle",
    model: "acp:claude-code",
    started_at: "2026-12-10T00:00:00Z",
    last_activity_at: "2026-12-10T00:00:00Z",
    exchanges: 1,
    children: 0,
    current: true,
    default: true,
    archived: false,
    mode: "default",
    can_message: true,
  };
  let state = withSessions(emptyProjectState(), [session]);
  state = applyEvent(state, {
    type: "session.mode_updated",
    seq: 5,
    session_id: "ses_1",
    mode: "plan",
    enforcement: "native",
    available_modes: [
      { id: "default", label: "Default", group: "builtin", source: "acp", enforcement: "native" },
      { id: "plan", label: "Plan", group: "builtin", source: "acp", enforcement: "native" },
    ],
  });
  const updated = state.sessions.list.find((s) => s.id === "ses_1");
  assert.equal(updated?.mode, "plan");
  assert.equal(updated?.mode_enforcement, "native");
  assert.equal(updated?.available_modes?.length, 2);
});
