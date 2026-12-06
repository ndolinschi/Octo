/*
 * Bots (Hub-and-Spoke always-on teammates): types, Bridge sub-API contract, and pure SSE state reducer.
 * Contract: apps/harness/docs/bots.md. Every Bridge member is optional (HTTP bridge and demo).
 */

import type { AccessMode, Approval, ConversationMarker, InputRequest, Message, ProjectMode, QueuedMessage } from "./types";

export type BotRole = "hub" | "spoke";

export type BotAvatarStyle = "grok" | "bottts-neutral" | "shapes" | "glass" | "thumbs";

export type BotAvatarIcon =
  | `${BotAvatarStyle}:${string}`
  | "orb"
  | "blob"
  | "splat"
  | "rect"
  | "pebble"
  | "diamond"
  | "clover"
  | "hex"
  | "circle"
  | "squircle"
  | "capsule"
  | "triangle"
  | "cloud"
  | "droplet"
  | "bot"
  | "sparkles"
  | "terminal"
  | "globe"
  | "shield"
  | "mail"
  | "radar"
  | "cpu"
  | "code"
  | "book";

export type BotAvatarColor = "ivory" | "accent" | "violet" | "emerald" | "amber" | "rose" | "cyan" | "slate" | "orange" | "pink";

export type BotUnattendedPolicy = "draft_only" | "supervised" | "autopilot";

export type BotState = "idle" | "working" | "waiting" | "queued" | "failed" | "stopped";

export type BotSuggestedAction = {
  id: string;
  label: string;
  description?: string;
  prompt: string;
};

export type Bot = {
  id: string;
  slug: string;
  name: string;
  role: BotRole;
  charter: string;
  avatar_icon: BotAvatarIcon;
  avatar_color: BotAvatarColor;
  pinned: boolean;
  hidden: boolean;
  enabled: boolean;
  model: string;
  access_mode: AccessMode;
  unattended_policy: BotUnattendedPolicy;
  session_id: string;
  host_project_id: string;
  linked_projects: string[];
  state: BotState;
  last_message?: string;
  last_activity_at?: string;
  pending_approvals: number;
  pending_inputs: number;
  needs_you: boolean;
  routine_count: number;
  active_routine_count: number;
  library_count: number;
  suggested_actions?: BotSuggestedAction[];
  created_at: string;
  updated_at: string;
};

export type BotTemplate = {
  id: string;
  name: string;
  role: BotRole;
  summary: string;
  charter: string;
  avatar_icon: BotAvatarIcon;
  avatar_color: BotAvatarColor;
  access_mode: AccessMode;
  unattended_policy: BotUnattendedPolicy;
  starter_routine?: {
    name: string;
    instruction: string;
    cron_expr: string;
    schedule_summary: string;
  };
};

export type BotsSettings = {
  enabled: boolean;
  hub_bot_id: string;
  delegation_enabled: boolean;
  max_concurrent: number;
  timezone: string;
  default_unattended_policy: BotUnattendedPolicy;
  hourly_routine_limit: number;
  per_routine_hourly_limit: number;
};

export type BotComputerState = "idle" | "waking" | "active" | "error";

export type BotComputerStatus = {
  backend_kind: string;
  state: BotComputerState;
  workspace_path: string;
  host_project_id: string;
  active_bots: string[];
  active_procs: number;
  disk_used_bytes: number;
  last_active_at?: string;
  error?: string;
};

export type BotsOverview = {
  bots: Bot[];
  settings: BotsSettings;
  computer: BotComputerStatus;
  templates: BotTemplate[];
  host_project_id: string;
};

export type CreateBotInput = {
  name: string;
  slug?: string;
  role?: BotRole;
  charter?: string;
  template_id?: string;
  avatar_icon?: BotAvatarIcon;
  avatar_color?: BotAvatarColor;
  pinned?: boolean;
  model?: string;
  access_mode?: AccessMode;
  unattended_policy?: BotUnattendedPolicy;
  linked_projects?: string[];
};

export type UpdateBotInput = {
  name?: string;
  role?: BotRole;
  charter?: string;
  avatar_icon?: BotAvatarIcon;
  avatar_color?: BotAvatarColor;
  pinned?: boolean;
  hidden?: boolean;
  enabled?: boolean;
  model?: string;
  access_mode?: AccessMode;
  unattended_policy?: BotUnattendedPolicy;
  linked_projects?: string[];
};

export type BotRoutineTriggerKind = "cron" | "webhook" | "event";
export type BotRoutineNotifyOn = "always" | "changes_only";
export type BotRoutineRunStatus = "queued" | "running" | "succeeded" | "failed" | "skipped_rate_limit";
export type BotRoutineTriggerSource = "schedule" | "webhook" | "event" | "manual_test";

export type BotRoutine = {
  id: string;
  bot_id: string;
  name: string;
  instruction: string;
  skill_id?: string;
  trigger_kind: BotRoutineTriggerKind;
  cron_expr: string;
  timezone: string;
  schedule_summary: string;
  has_webhook_secret: boolean;
  webhook_url?: string;
  event_filter?: Record<string, string>;
  notify_on: BotRoutineNotifyOn;
  enabled: boolean;
  last_run_at?: string;
  next_run_at?: string;
  last_status?: BotRoutineRunStatus;
  created_at: string;
  updated_at: string;
};

export type CreateRoutineInput = {
  name: string;
  instruction: string;
  skill_id?: string;
  trigger_kind: BotRoutineTriggerKind;
  cron_expr?: string;
  timezone?: string;
  schedule_summary?: string;
  event_filter?: Record<string, string>;
  notify_on?: BotRoutineNotifyOn;
  enabled?: boolean;
};

export type UpdateRoutineInput = Partial<CreateRoutineInput>;

export type RoutineWithSecret = {
  routine: BotRoutine;
  /** Returned only on creation or secret rotation for webhook-triggered routines. */
  webhook_secret?: string;
};

export type BotRoutineRun = {
  id: string;
  routine_id: string;
  routine_name?: string;
  bot_id: string;
  trigger_source: BotRoutineTriggerSource;
  status: BotRoutineRunStatus;
  turn_message_id?: number;
  payload_preview?: string;
  summary?: string;
  error?: string;
  started_at: string;
  finished_at?: string;
};

export type BotHandoffStatus = "pending" | "running" | "completed" | "failed";

export type BotHandoff = {
  id: string;
  from_bot_id: string;
  from_bot_name?: string;
  to_bot_id: string;
  to_bot_name?: string;
  title: string;
  brief: string;
  artifact_paths: string[];
  acceptance_criteria?: string;
  status: BotHandoffStatus;
  request_message_id?: number;
  response_message_id?: number;
  result_summary?: string;
  created_at: string;
  updated_at: string;
};

export type BotLibraryKind = "media" | "file" | "page" | "link";

export type BotLibraryItem = {
  id: string;
  bot_id: string;
  kind: BotLibraryKind;
  title: string;
  path_or_url: string;
  mime_type?: string;
  size_bytes: number;
  message_id?: number;
  pinned: boolean;
  /** Optional inline preview URL or data URI (used by demo or attachment thumbnails). */
  preview_url?: string;
  /** Optional text/markdown content preview. */
  preview_text?: string;
  created_at: string;
};

export type CreateLibraryItemInput = {
  kind: BotLibraryKind;
  title: string;
  path_or_url: string;
  mime_type?: string;
  size_bytes?: number;
  message_id?: number;
};

export type BotSkill = {
  id: string;
  slug: string;
  name: string;
  description: string;
  scope: string;
  instructions_md: string;
  requires_approval: boolean;
  created_at: string;
  updated_at: string;
};

export type CreateSkillInput = {
  name: string;
  slug?: string;
  description: string;
  scope?: string;
  instructions_md: string;
  requires_approval?: boolean;
};

export type UpdateSkillInput = Partial<Omit<CreateSkillInput, "slug">>;

export type BotDetail = {
  bot: Bot;
  routines: BotRoutine[];
  handoffs: BotHandoff[];
  library_recent: BotLibraryItem[];
};

export type BotThread = {
  bot: Bot;
  host_project_id: string;
  session_id: string;
  messages: Message[];
  compactions: ConversationMarker[];
  handoffs: BotHandoff[];
  routine_runs: BotRoutineRun[];
  approvals: Approval[];
  inputs: InputRequest[];
};

export type SendBotMessageResult = {
  message?: Message;
  queued?: QueuedMessage;
  waiting_for?: "turn" | "slot";
};

export type BotEvent =
  | { type: "bot.updated"; seq: number; bot: Bot }
  | { type: "bot.deleted"; seq: number; bot_id: string }
  | { type: "routine.updated"; seq: number; routine: BotRoutine; deleted?: false }
  | { type: "routine.updated"; seq: number; bot_id: string; routine_id: string; deleted: true }
  | { type: "routine.run"; seq: number; run: BotRoutineRun }
  | { type: "handoff.updated"; seq: number; handoff: BotHandoff }
  | { type: "library.updated"; seq: number; item: BotLibraryItem; deleted?: false }
  | { type: "library.updated"; seq: number; bot_id: string; item_id: string; deleted: true }
  | { type: "computer.status"; seq: number; computer: BotComputerStatus }
  | { type: "settings.updated"; seq: number; settings: BotsSettings };

export type BotsState = {
  bots: Bot[];
  settings: BotsSettings | null;
  computer: BotComputerStatus | null;
  templates: BotTemplate[];
  hostProjectId: string;
  routinesByBot: Record<string, BotRoutine[]>;
  runsByRoutine: Record<string, BotRoutineRun[]>;
  handoffsByBot: Record<string, BotHandoff[]>;
  libraryByBot: Record<string, BotLibraryItem[]>;
};

export const EMPTY_BOTS_STATE: BotsState = {
  bots: [],
  settings: null,
  computer: null,
  templates: [],
  hostProjectId: "__bots__",
  routinesByBot: {},
  runsByRoutine: {},
  handoffsByBot: {},
  libraryByBot: {},
};

function upsertById<T extends { id: string }>(list: readonly T[] | undefined, item: T, prepend = false): T[] {
  const cur = list ?? [];
  const idx = cur.findIndex((x) => x.id === item.id);
  if (idx >= 0) {
    const next = cur.slice();
    next[idx] = item;
    return next;
  }
  return prepend ? [item, ...cur] : [...cur, item];
}

/** Pure reducer folding a `BotEvent` into `BotsState`. */
export function applyBotEvent(state: BotsState, event: BotEvent): BotsState {
  switch (event.type) {
    case "bot.updated": {
      let bots = upsertById(state.bots, event.bot);
      if (event.bot.role === "hub") {
        bots = bots.map((b) => (b.id !== event.bot.id && b.role === "hub" ? { ...b, role: "spoke" } : b));
      }
      return { ...state, bots };
    }
    case "bot.deleted": {
      const bots = state.bots.filter((b) => b.id !== event.bot_id);
      const removedRoutines = state.routinesByBot[event.bot_id] ?? [];
      const { [event.bot_id]: _r, ...routinesByBot } = state.routinesByBot;
      const { [event.bot_id]: _h, ...handoffsByBot } = state.handoffsByBot;
      const { [event.bot_id]: _l, ...libraryByBot } = state.libraryByBot;
      let runsByRoutine = state.runsByRoutine;
      if (removedRoutines.length > 0) {
        const drop = new Set(removedRoutines.map((r) => r.id));
        runsByRoutine = Object.fromEntries(Object.entries(state.runsByRoutine).filter(([id]) => !drop.has(id)));
      }
      void _r;
      void _h;
      void _l;
      return { ...state, bots, routinesByBot, runsByRoutine, handoffsByBot, libraryByBot };
    }
    case "routine.updated": {
      if (event.deleted) {
        const cur = state.routinesByBot[event.bot_id] ?? [];
        const { [event.routine_id]: _runs, ...runsByRoutine } = state.runsByRoutine;
        void _runs;
        return {
          ...state,
          routinesByBot: { ...state.routinesByBot, [event.bot_id]: cur.filter((r) => r.id !== event.routine_id) },
          runsByRoutine,
        };
      }
      const bid = event.routine.bot_id;
      return {
        ...state,
        routinesByBot: { ...state.routinesByBot, [bid]: upsertById(state.routinesByBot[bid], event.routine) },
      };
    }
    case "routine.run": {
      const rid = event.run.routine_id;
      const nextRuns = upsertById(state.runsByRoutine[rid], event.run, true).slice(0, 20);
      return { ...state, runsByRoutine: { ...state.runsByRoutine, [rid]: nextRuns } };
    }
    case "handoff.updated": {
      const h = event.handoff;
      const next = { ...state.handoffsByBot };
      next[h.from_bot_id] = upsertById(next[h.from_bot_id], h, true).slice(0, 50);
      if (h.to_bot_id !== h.from_bot_id) {
        next[h.to_bot_id] = upsertById(next[h.to_bot_id], h, true).slice(0, 50);
      }
      return { ...state, handoffsByBot: next };
    }
    case "library.updated": {
      if (event.deleted) {
        const cur = state.libraryByBot[event.bot_id] ?? [];
        return {
          ...state,
          libraryByBot: { ...state.libraryByBot, [event.bot_id]: cur.filter((i) => i.id !== event.item_id) },
        };
      }
      const bid = event.item.bot_id;
      return {
        ...state,
        libraryByBot: { ...state.libraryByBot, [bid]: upsertById(state.libraryByBot[bid], event.item, true).slice(0, 200) },
      };
    }
    case "computer.status":
      return { ...state, computer: event.computer };
    case "settings.updated":
      return { ...state, settings: event.settings };
  }
}

export type BotsApi = {
  list(): Promise<BotsOverview>;
  bootstrap(): Promise<BotsOverview>;
  updateSettings(patch: Partial<BotsSettings>): Promise<BotsSettings>;
  create(input: CreateBotInput): Promise<Bot>;
  get(botId: string): Promise<BotDetail>;
  update(botId: string, patch: UpdateBotInput): Promise<Bot>;
  delete(botId: string): Promise<void>;
  getThread(botId: string): Promise<BotThread>;
  sendMessage(botId: string, text: string, opts?: { mode?: ProjectMode; attachments?: string[] }): Promise<SendBotMessageResult>;
  stop(botId: string): Promise<Bot>;
  listRoutines(botId: string): Promise<BotRoutine[]>;
  createRoutine(botId: string, input: CreateRoutineInput): Promise<RoutineWithSecret>;
  updateRoutine(botId: string, routineId: string, patch: UpdateRoutineInput): Promise<BotRoutine>;
  deleteRoutine(botId: string, routineId: string): Promise<void>;
  testRoutine(botId: string, routineId: string): Promise<BotRoutineRun>;
  rotateRoutineWebhook(botId: string, routineId: string): Promise<RoutineWithSecret>;
  listRoutineRuns(botId: string, routineId: string): Promise<BotRoutineRun[]>;
  listLibrary(botId: string, params?: { kind?: BotLibraryKind; pinned?: boolean; q?: string }): Promise<BotLibraryItem[]>;
  createLibraryItem(botId: string, input: CreateLibraryItemInput): Promise<BotLibraryItem>;
  updateLibraryItem(botId: string, itemId: string, patch: { pinned?: boolean; title?: string }): Promise<BotLibraryItem>;
  deleteLibraryItem(botId: string, itemId: string): Promise<void>;
  listHandoffs(botId: string): Promise<BotHandoff[]>;
  listSkills(): Promise<BotSkill[]>;
  createSkill(input: CreateSkillInput): Promise<BotSkill>;
  updateSkill(skillId: string, patch: UpdateSkillInput): Promise<BotSkill>;
  deleteSkill(skillId: string): Promise<void>;
  getComputer(): Promise<BotComputerStatus>;
  wakeComputer(): Promise<BotComputerStatus>;
  resetComputerTemp(): Promise<BotComputerStatus>;
  subscribe(onEvent: (event: BotEvent) => void, onError?: (err: Error) => void): () => void;
};
