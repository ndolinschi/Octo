import {
  BridgeError,
  type Bridge,
  type ExportedModZip,
  type LocalModRecord,
  type ModeEnforcement,
  type ModeSpec,
  type ModesApi,
  type PluginModRecord,
  type SessionModeInfo,
  type SessionModesResponse,
  type SetSessionModeInput,
  type SetSessionModeResult,
} from "@octo/agent-client";
import { clone, emit, type ProjectRecord } from "./store";

const DELAY_MS = 40;
const delay = () => new Promise((r) => setTimeout(r, DELAY_MS));

const SEEDED_LOCAL_MODS: LocalModRecord[] = [
  {
    id: "reviewer",
    name: "Reviewer",
    icon: "eye",
    description: "Read-only code review mode with strict write/exec blocks",
    baseMode: "plan",
    systemPrompt: "Focus on correctness, security, edge cases, and maintainability. Do not modify files.",
    toolPolicy: {
      allow: [{ toolKind: "read" }, { toolKind: "search" }],
      deny: [{ toolKind: "write" }, { toolKind: "edit" }, { toolKind: "exec" }],
      ask: [{ toolKind: "fetch", reason: "Confirm external doc lookups during review" }],
    },
    createdAt: "2026-12-09T10:00:00Z",
    updatedAt: "2026-12-09T10:00:00Z",
  },
  {
    id: "docs-writer",
    name: "Docs writer",
    icon: "book",
    description: "May edit Markdown files only; blocks code changes and commands",
    baseMode: "accept_edits",
    systemPrompt: "Keep documentation concise, accurate, and aligned with the codebase.",
    toolPolicy: {
      allow: [
        { toolKind: "read" },
        { toolKind: "search" },
        { toolKind: "write", paths: ["*.md", "docs/**"] },
        { toolKind: "edit", paths: ["*.md", "docs/**"] },
      ],
      deny: [{ toolKind: "write" }, { toolKind: "edit" }, { toolKind: "exec" }],
    },
    createdAt: "2026-12-09T11:30:00Z",
    updatedAt: "2026-12-09T11:30:00Z",
  },
];

const SEEDED_PLUGIN_MODS: PluginModRecord[] = [
  {
    id: "test-fixer",
    name: "Test fixer",
    icon: "flask",
    description: "Edits *_test.* files and runs test suites",
    baseMode: "accept_edits",
    pluginId: "octo.mods-pack",
    pluginName: "Mods Pack",
    enabled: true,
    systemPrompt: "Fix failing tests without altering production logic unless explicitly approved.",
    toolPolicy: {
      allow: [{ toolKind: "read" }, { toolKind: "search" }, { toolKind: "edit", paths: ["*_test.*", "*.test.*"] }, { toolKind: "exec" }],
      deny: [{ toolKind: "write" }, { toolKind: "edit" }],
    },
  },
];

/** Minimal stored (uncompressed) ZIP archive builder so Export .zip produces a real octo.plugin/v1 bundle in demo mode. */
function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let i = 0; i < 8; i += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildStoredZip(files: readonly { name: string; content: string }[]): ArrayBuffer {
  const enc = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBytes = enc.encode(file.name);
    const dataBytes = enc.encode(file.content);
    const sum = crc32(dataBytes);

    const local = new Uint8Array(30 + nameBytes.length + dataBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint32(14, sum, true);
    lv.setUint32(18, dataBytes.length, true);
    lv.setUint32(22, dataBytes.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(dataBytes, 30 + nameBytes.length);
    locals.push(local);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint32(16, sum, true);
    cv.setUint32(20, dataBytes.length, true);
    cv.setUint32(24, dataBytes.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centrals.push(central);

    offset += local.length;
  }

  const cdSize = centrals.reduce((n, b) => n + b.length, 0);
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
  for (const b of locals) {
    out.set(b, pos);
    pos += b.length;
  }
  for (const b of centrals) {
    out.set(b, pos);
    pos += b.length;
  }
  out.set(eocd, pos);
  return out.buffer;
}

export function withDemoModes(base: Bridge, records: Map<string, ProjectRecord>): Bridge {
  const localMods = new Map<string, LocalModRecord>(SEEDED_LOCAL_MODS.map((m) => [m.id, clone(m)]));
  const pluginMods: PluginModRecord[] = SEEDED_PLUGIN_MODS.map((m) => clone(m));
  /** Keyed by `${projectId}:${sessionId ?? ""}` -> persisted session mode id. */
  const sessionModeState = new Map<string, string>();

  const isAcpProject = (rec: ProjectRecord) => rec.project.models.orchestrator.startsWith("acp:");

  const buildAvailableModes = (rec: ProjectRecord): SessionModeInfo[] => {
    const acp = isAcpProject(rec);
    const nativeOrOcto: ModeEnforcement = acp ? "native" : "octo";
    const builtins: SessionModeInfo[] = [
      {
        id: "default",
        label: "Ask before edits",
        description: "Prompts before file edits and shell commands",
        group: "builtin",
        source: acp ? "acp" : "builtin",
        enforcement: nativeOrOcto,
        requires_confirmation: false,
      },
      {
        id: "accept_edits",
        label: "Accept edits",
        description: "Auto-approves in-project file edits; asks before commands",
        group: "builtin",
        source: acp ? "acp" : "builtin",
        enforcement: nativeOrOcto,
        requires_confirmation: false,
      },
      {
        id: "plan",
        label: "Plan",
        description: "Read-only exploration; produces a plan for you to approve",
        group: "builtin",
        source: acp ? "acp" : "builtin",
        enforcement: nativeOrOcto,
        requires_confirmation: false,
      },
      {
        id: "bypass",
        label: "Bypass permissions",
        description: "Runs edits and commands without asking",
        group: "builtin",
        source: acp ? "acp" : "builtin",
        enforcement: nativeOrOcto,
        requires_confirmation: true,
      },
    ];

    const natives: SessionModeInfo[] = acp
      ? [
          {
            id: "acp:dontAsk",
            label: "Don't Ask (Claude Code)",
            description: "Native agent mode that denies unapproved prompts without interrupting",
            icon: "terminal",
            group: "native",
            source: "acp",
            enforcement: "native",
            native_id: "dontAsk",
          },
        ]
      : [];

    const mods: SessionModeInfo[] = [
      ...[...localMods.values()].map((m): SessionModeInfo => ({
        id: `mod:${m.id}`,
        label: m.name,
        ...(m.description ? { description: m.description } : {}),
        ...(m.icon ? { icon: m.icon } : {}),
        group: "mod",
        source: "local",
        enforcement: "octo",
        requires_confirmation: m.baseMode === "bypass",
        ...(m.baseMode ? { base_mode: m.baseMode } : {}),
      })),
      ...pluginMods.map((m): SessionModeInfo => ({
        id: `ext:${m.pluginId}:${m.id}`,
        label: m.name,
        ...(m.description ? { description: m.description } : {}),
        ...(m.icon ? { icon: m.icon } : {}),
        group: "mod",
        source: "plugin",
        enforcement: "octo",
        requires_confirmation: m.baseMode === "bypass",
        plugin_id: m.pluginId,
        ...(m.baseMode ? { base_mode: m.baseMode } : {}),
      })),
    ];

    return [...builtins, ...natives, ...mods];
  };

  const getRec = (projectId: string): ProjectRecord => {
    const rec = records.get(projectId);
    if (!rec) throw new BridgeError(404, "not_found", "project not found");
    return rec;
  };

  const stateKey = (projectId: string, sessionId?: string) => `${projectId}:${sessionId ?? "default"}`;

  const getModesFor = async (projectId: string, sessionId?: string): Promise<SessionModesResponse> => {
    await delay();
    const rec = getRec(projectId);
    const modes = buildAvailableModes(rec);
    const current = sessionModeState.get(stateKey(projectId, sessionId)) ?? (rec.project.mode === "plan" ? "plan" : "default");
    const hit = modes.find((m) => m.id === current) ?? modes[0];
    return {
      current_mode: hit?.id ?? "default",
      enforcement: hit?.enforcement ?? "octo",
      modes,
    };
  };

  const setModeFor = async (projectId: string, input: SetSessionModeInput, sessionId?: string): Promise<SetSessionModeResult> => {
    await delay();
    const rec = getRec(projectId);
    const modes = buildAvailableModes(rec);
    const target = modes.find((m) => m.id === input.mode);
    if (!target) throw new BridgeError(400, "invalid_mode", `unknown mode "${input.mode}"`);
    if ((target.requires_confirmation || target.id === "bypass" || target.base_mode === "bypass") && input.confirmed !== true) {
      throw new BridgeError(400, "confirmation_required", "Switching to bypass mode requires explicit confirmation.");
    }
    sessionModeState.set(stateKey(projectId, sessionId), target.id);
    if (!sessionId) {
      rec.project.mode = target.id === "plan" ? "plan" : "agent";
    }
    emit(rec, {
      type: "session.mode_updated",
      ...(sessionId ? { session_id: sessionId } : {}),
      mode: target.id,
      enforcement: target.enforcement,
      available_modes: modes,
    });
    return {
      current_mode: target.id,
      enforcement: target.enforcement,
    };
  };

  const modesApi: ModesApi = {
    list: async () => {
      await delay();
      return {
        modes: [...localMods.values()].map((m) => clone(m)),
        pluginModes: pluginMods.map((m) => clone(m)),
      };
    },
    create: async (spec: ModeSpec) => {
      await delay();
      if (localMods.has(spec.id)) throw new BridgeError(409, "already_exists", `mod "${spec.id}" already exists`);
      const now = new Date().toISOString();
      const created: LocalModRecord = { ...clone(spec), createdAt: now, updatedAt: now };
      localMods.set(created.id, created);
      return clone(created);
    },
    update: async (id: string, spec: ModeSpec) => {
      await delay();
      const prev = localMods.get(id);
      if (!prev) throw new BridgeError(404, "not_found", `mod "${id}" not found`);
      const updated: LocalModRecord = { ...clone(spec), id, createdAt: prev.createdAt ?? new Date().toISOString(), updatedAt: new Date().toISOString() };
      localMods.set(id, updated);
      return clone(updated);
    },
    remove: async (id: string) => {
      await delay();
      if (!localMods.delete(id)) throw new BridgeError(404, "not_found", `mod "${id}" not found`);
      return { deleted: true, id };
    },
    exportZip: async (id: string): Promise<ExportedModZip> => {
      await delay();
      const mod = localMods.get(id);
      if (!mod) throw new BridgeError(404, "not_found", `mod "${id}" not found`);
      const { createdAt: _c, updatedAt: _u, created_at: _ca, updated_at: _ua, ...spec } = mod;
      const manifest = {
        apiVersion: "octo.plugin/v1",
        id: `local.mod.${mod.id}`,
        name: mod.name,
        version: "1.0.0",
        ...(mod.description ? { description: mod.description } : {}),
        permissions: [],
        modes: [spec],
      };
      const data = buildStoredZip([{ name: "plugin.json", content: JSON.stringify(manifest, null, 2) + "\n" }]);
      return { data, filename: `octo-mod-${mod.id}.zip`, type: "application/zip" };
    },
  };

  return {
    ...base,
    modes: modesApi,
    getModes: (projectId) => getModesFor(projectId),
    setMode: (projectId, input) => setModeFor(projectId, input),
    getSessionModes: (projectId, sid) => getModesFor(projectId, sid),
    setSessionMode: (projectId, sid, input) => setModeFor(projectId, input, sid),
    sendOrQueueMessage: (projectId, text, opts) => {
      const mode = opts?.mode ?? sessionModeState.get(stateKey(projectId));
      const merged = mode ? { ...opts, mode } : opts;
      if (base.sendOrQueueMessage) return base.sendOrQueueMessage(projectId, text, merged);
      return base.sendMessage(projectId, text).then((message) => ({ message }));
    },
    sendSessionMessage: (projectId, sid, text, opts) => {
      const mode = opts?.mode ?? sessionModeState.get(stateKey(projectId, sid)) ?? sessionModeState.get(stateKey(projectId));
      const merged = mode ? { ...opts, mode } : opts;
      return base.sendSessionMessage(projectId, sid, text, merged);
    },
    approvePlan: async (projectId, planId, opts) => {
      if (!base.approvePlan) throw new BridgeError(404, "not_found", "plans not supported");
      const res = await base.approvePlan(projectId, planId, opts);
      const nextMode = opts?.next_mode ?? "default";
      await setModeFor(projectId, { mode: nextMode, ...(opts?.confirmed ? { confirmed: true } : {}) }).catch(() => undefined);
      return { ...res, mode: nextMode };
    },
  };
}
