import type { Message, SummarySource } from "./types";
import type { QueuedMessage } from "./typesChanges";
import type { TaskFact } from "./typesMemory";

// Parity B3, B5, B6, B7. Re-exported from types.ts.

// --- parity B3, B5, B6, B7 -------------------------------------------------------------------------------------

/** The result of a plan-mode turn. */
export type Plan = {
  id: string;
  turn_id: number;
  text: string;
  status: "pending" | "approved";
  created_at: string;
  approved_at: string | null;
  session_id?: string;
};

export type RewindFile = { folder: string; path: string; action: "restore" | "delete"; change_ids: number[] };
/** `modified_outside`: changed outside the harness since its last recorded change; `unavailable`: the earlier or later content was not kept. */
export type RewindConflict = { folder: string; path: string; reason: "modified_outside" | "unavailable" | "folder_missing" };
/** What `rewind` did, or with `dry_run` would do. A real rewind with conflicts is `409 rewind_conflict` whose `error.details` is this report. */
export type RewindReport = {
  dry_run: boolean;
  message_id: number;
  /** The request's text, to put back in the composer. */
  request_text: string;
  files: RewindFile[];
  conflicts: RewindConflict[];
  messages_cut: number;
  agents_cut: number;
  /** An ACP orchestrator's session cannot be rewound in place: the next turn starts a new session with a recap. */
  acp_session_reset: boolean;
};

export type CompactResult = { upto_message_id: number; at: string; summary_tokens: number; message_count: number; manual: true };
/** B11: what `compactNow` answers (202) for an ACP orchestrator whose agent advertises `compact`: `/compact` was sent to it as a turn. */
export type CompactSentToAgent = { sent_to_agent: true; message: Message };

/** B11: an Octo slash command (run by the host or by calling `endpoint`, never sent as text). */
export type OctoSlashCommand = {
  name: string;
  description: string;
  /** Argument hint, e.g. `ask|plan|agent`. */
  args?: string;
  available: boolean;
  /** Why it is unavailable (show it on the disabled row). */
  reason?: string;
  /** What to call, e.g. `POST /v1/projects/{id}/clear`. */
  endpoint: string;
};
/** B11: a command an ACP agent advertises (`available_commands_update`); choosing one sends `/<name> <args>` as the message. */
export type AgentSlashCommand = { name: string; description: string; input_hint?: string };
/** B11: `GET /v1/projects/{id}/slash-commands`. `agent` is null for the built-in loop; `pending` while the agent has not advertised a list yet. */
export type SlashCommands = {
  octo: OctoSlashCommand[];
  agent: { id: string; label: string; commands: AgentSlashCommand[]; pending?: boolean } | null;
};
/** B11: `POST /v1/projects/{id}/clear`. */
export type ClearResult = {
  conversation_id: string;
  upto_message_id: number;
  at: string;
  /** The session that ended. */
  title: string;
  summary: string;
  summary_source: SummarySource;
  /** Memory M4: the memory session the next request joins (empty until its first request) and the one that ended; `getMemorySession(previous_session_id).session.summary` is this summary. */
  session_id?: string;
  previous_session_id?: string;
};
/** B11: `POST /v1/projects/{id}/facts` (the user's `/remember`) and what `fact.remembered` carries. */
export type RememberedFact = { task_id: string; fact: TaskFact };
export type RememberKind = "fact" | "decision" | "preference" | "todo";

/** A past request found by `searchRequests`. */
export type RequestHit = { project_id: string; project_name: string; message_id: number; snippet: string; date: string };
export type QueueState = { paused: boolean; messages: QueuedMessage[]; session_id?: string };
/** What POST .../messages answers: the started turn's message, or (a turn is running) the queued one. */
export type SendResult = { message: Message; queued?: undefined } | { queued: QueuedMessage; message?: undefined; waiting_for?: "turn" | "slot" };
