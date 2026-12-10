/**
 * Claude Code-style per-session Modes and Mods (`octo.plugin/v1` `modes[]`, `{dataDir}/mods.json`,
 * `/v1/modes`, and `/v1/projects/{pid}/[sessions/{sid}/]modes`).
 */
import type { ProjectSession } from "./typesSessions";

/** Normalized tool kinds across built-in loop, MCP, ACP, and Code Mode. */
export type ToolKind = "read" | "write" | "edit" | "exec" | "fetch" | "search" | "other";

/** Built-in canonical session mode ids (`bypass` is never the default and requires confirmation). */
export type BaseModeId = "default" | "accept_edits" | "plan" | "bypass";

/** Whether a mode is enforced natively by an ACP agent or by Octo's harness policy/prompts. */
export type ModeEnforcement = "native" | "octo";

export type ToolPolicyEntry = {
  toolKind?: ToolKind | "*";
  paths?: string[];
  reason?: string;
};

export type ModeToolPolicy = {
  allow?: ToolPolicyEntry[];
  deny?: ToolPolicyEntry[];
  ask?: ToolPolicyEntry[];
};

/**
 * Shared Mod schema used identically in `plugin.json` (`modes[]`), `{dataDir}/mods.json`,
 * `/v1/modes`, `.zip` export, and Settings -> Modes.
 */
export type ModeSpec = {
  id: string;
  name: string;
  icon?: string;
  description?: string;
  baseMode?: BaseModeId;
  systemPrompt?: string;
  toolPolicy?: ModeToolPolicy;
  model?: string;
  hooks?: string[];
  acpMode?: string;
};

export type LocalModRecord = ModeSpec & {
  createdAt?: string;
  updatedAt?: string;
  created_at?: string;
  updated_at?: string;
};

export type PluginModRecord = ModeSpec & {
  pluginId: string;
  pluginName?: string;
  qualifiedId?: string;
  enabled?: boolean;
};

export type ModesListResponse = {
  modes: LocalModRecord[];
  pluginModes: PluginModRecord[];
};

export type SessionModeGroup = "builtin" | "native" | "mod";
export type SessionModeSource = "builtin" | "acp" | "plugin" | "local";

export type SessionModeInfo = {
  id: string;
  label: string;
  description?: string;
  icon?: string;
  group: SessionModeGroup;
  source: SessionModeSource;
  enforcement: ModeEnforcement;
  requires_confirmation?: boolean;
  plugin_id?: string;
  native_id?: string;
  base_mode?: string;
};

export type SessionModesResponse = {
  current_mode: string;
  enforcement: ModeEnforcement;
  modes: SessionModeInfo[];
};

export type SetSessionModeInput = {
  mode: string;
  confirmed?: boolean;
};

export type SetSessionModeResult = {
  session?: ProjectSession;
  current_mode: string;
  enforcement: ModeEnforcement;
};

export type ExportedModZip = {
  data: ArrayBuffer;
  filename: string;
  type: string;
};

export type SessionModeUpdatedEvent = {
  type: "session.mode_updated";
  seq: number;
  session_id?: string;
  mode: string;
  enforcement: ModeEnforcement;
  available_modes?: SessionModeInfo[];
};

/** Local-only `/v1/modes` CRUD + plugin `.zip` export API (loaded lazily by `createHttpBridge`). */
export interface ModesApi {
  list(): Promise<ModesListResponse>;
  create(spec: ModeSpec): Promise<LocalModRecord>;
  update(id: string, spec: ModeSpec): Promise<LocalModRecord>;
  remove(id: string): Promise<{ deleted: true; id: string }>;
  exportZip(id: string): Promise<ExportedModZip>;
}
