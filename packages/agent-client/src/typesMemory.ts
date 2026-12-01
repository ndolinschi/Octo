import type { ProvidersResponse } from "./types";
import type { RememberKind } from "./typesParity";

// Diagnostics (R1) and orchestrator memory (M1). Re-exported from types.ts.

// --- R1: diagnostics ------------------------------------------------------------------------------------------

export type DiagnosticsProbe = {
  ran: boolean;
  /** Null when the probe did not run or was inconclusive. */
  logged_in: boolean | null;
  reason: string;
};
export type DiagnosticsAgent = {
  id: string;
  label: string;
  available: boolean;
  /** Resolved path of the agent's program, or "not found". */
  command: string;
  unavailable_reason?: string;
  requires: { command: string; found: string }[];
  probe: DiagnosticsProbe;
  login_hint?: string;
  install_hint?: string;
  flat_rate: boolean;
  /** The CLI's version check, for an agent whose manifest has one (Antigravity): absent otherwise. */
  version?: DiagnosticsVersion;
};
/** One agent CLI's version check: `too_old` only when a version was read and is below `min`. */
export type DiagnosticsVersion = {
  ran: boolean;
  version?: string;
  min?: string;
  too_old: boolean;
  reason: string;
  at?: string;
};
/** `GET /v1/diagnostics`: what a problem report needs, without secrets (names of variables, never values). */
export type Diagnostics = {
  generated_at: string;
  version: string;
  go_version: string;
  os: string;
  arch: string;
  data_dir: string;
  path_for_children: string;
  env_set: string[];
  builtin_loop: { available: boolean; reason?: string };
  router: { base_url: string; detected: boolean; capabilities: string[] };
  agents: DiagnosticsAgent[];
  acp_trace: { enabled: boolean; dir: string; files: string[] };
  log_tail: string[];
  problems: string[];
};

/** Older name of `ProvidersResponse`, kept for the UI's imports. */
export type ProviderList = ProvidersResponse;

// --- M1: orchestrator memory ----------------------------------------------------------------------------------

export type TaskStatus = "open" | "done" | "dropped";
/** Wording of the user kept exactly, with the message it came from. */
export type TaskQuote = { text: string; message_id: number };
/** A short standalone statement with its date; `superseded_by` names the newer fact (of the same task) that replaced it. */
export type TaskFact = {
  id: string;
  text: string;
  date: string;
  message_id: number;
  superseded_by?: string;
  /** Set on items stored by `remember`: its kind, subject, and who kept it (an agent id, or "user"). */
  kind?: RememberKind;
  about?: string;
  remembered_by?: string;
};
/** A task record: the detail map of one piece of work. */
export type Task = {
  id: string;
  title: string;
  status: TaskStatus;
  goal: string;
  /**
   * Who wrote the goal: `rule` (the request minimally rewritten by a rule, when no model digested the turn), the
   * orchestrator, or the digest. `harness` (the raw first words of the request) is only on tasks from before M6
   * that the clean-up kept.
   */
  goal_by: "harness" | "rule" | "orchestrator" | "digest";
  /** True while the record is the one the harness opened for a request and nobody has edited. */
  auto: boolean;
  constraints: string[];
  acceptance: string[];
  quotes: TaskQuote[];
  decisions: string[];
  outcome: string;
  files: string[];
  facts: TaskFact[];
  message_ids: number[];
  created_at: string;
  updated_at: string;
  /** M6: what is done and what is left (a model's digest, or built from the changes ledger without one). Always sent by a harness that has M6. */
  state_summary?: string;
  /** M6: unanswered questions the digest found; a task with some is unfinished. */
  open_questions?: string[];
  /** M6: the digest said the goal is not met or left questions, or the last turn failed: `/clear` keeps such a task open. */
  unfinished?: boolean;
  /** M6: why a done or dropped task closed: "goal met", "turn completed", "cleared", "stopped", "closed by the orchestrator", "dropped: no activity". Absent while open. */
  closed_reason?: string;
  /** M6: the memory session the task started in (absent on a task from before sessions). */
  session_id?: string;
  /** Decision 95 c: true when that session was deleted by the person. The record and its facts stay. */
  session_deleted?: boolean;
  /** M6: the exchanges (M4) of the turns that worked on the task, oldest first. */
  exchange_ids?: string[];
};
export type MemoryFile = { path: string; summary: string; content?: string; size: number; created_at: string; updated_at: string };
/** `GET .../memory`: the files without content and the harness-generated INDEX.md text. */
export type MemoryList = { files: MemoryFile[]; index: string };
export type MemorySearchKind = "tasks" | "facts" | "files" | "messages" | "exchanges";
export type MemoryHit = {
  kind: "task" | "fact" | "file" | "message" | "exchange";
  id: string;
  title: string;
  /** At most 300 characters around the match. */
  snippet: string;
  date: string;
  /** Set on a fact a newer one replaced; such hits come after current ones. */
  superseded?: boolean;
  /** The message a fact came from (the exact words are one recall away). */
  message_id?: number;
  task_id?: string;
  /** M4: on an `exchange` hit, the session it belongs to (`id` is the exchange id). */
  session_id?: string;
};
/** Up to 10 hits; with none, `message` is "nothing in memory matches". */
export type MemorySearchResult = { hits: MemoryHit[]; message?: string };
export type MemorySearchParams = { q: string; in?: MemorySearchKind[]; after?: string; before?: string; limit?: number };
