import {
  BridgeError,
  type Bridge,
  type ExportedModZip,
  type LocalModRecord,
  type ModeSpec,
  type ModesApi,
  type PluginModRecord,
  type SessionModesResponse,
  type SetSessionModeInput,
  type SetSessionModeResult,
} from "@octo/agent-client";
import { buildStoredZip } from "./demoZip";
import { buildAvailableModes as buildModes, SEEDED_LOCAL_MODS, SEEDED_PLUGIN_MODS } from "./modesCatalog";
import { clone, emit, type ProjectRecord } from "./store";

const DELAY_MS = 40;
const delay = () => new Promise((r) => setTimeout(r, DELAY_MS));

export function withDemoModes(base: Bridge, records: Map<string, ProjectRecord>): Bridge {
  const localMods = new Map<string, LocalModRecord>(SEEDED_LOCAL_MODS.map((m) => [m.id, clone(m)]));
  const pluginMods: PluginModRecord[] = SEEDED_PLUGIN_MODS.map((m) => clone(m));
  /** Keyed by `${projectId}:${sessionId ?? ""}` -> persisted session mode id. */
  const sessionModeState = new Map<string, string>();

  const buildAvailableModes = (rec: ProjectRecord) => buildModes(rec, localMods.values(), pluginMods);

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
