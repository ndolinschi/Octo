import type { Agent, Message, SummarySource } from "./types";
import type { QueuedMessage } from "./typesChanges";
import type { ModeEnforcement, SessionModeInfo } from "./typesModes";

// Sessions (M4) and project sessions. Re-exported from types.ts.

// --- M4: sessions ---------------------------------------------------------------------------------------------
/** A run of exchanges in one conversation. `reason` says why it ended (`clear`, `rewind`); absent while open or when it just went quiet. */
export type MemorySession = {
  id: string;
  title: string;
  started_at: string;
  ended_at: string;
  /** Exchanges that were not forgotten. */
  exchanges: number;
  open: boolean;
  reason?: string;
  /** The summary a `/clear` wrote when it ended this session (`summary_source`: who wrote it); absent for a session that ended otherwise. */
  summary?: string;
  summary_source?: SummarySource;
};
export type ExchangeStatus = "completed" | "failed" | "stopped";
/** One request and its answer. A forgotten one stays as a marker: `removed: true`, empty texts. */
export type MemoryExchange = {
  id: string;
  session_id?: string;
  /** The user message that started the turn (what "Open in conversation" goes to). */
  turn_id: number;
  /** The assistant message that answered; 0 when none did. */
  message_id: number;
  request: string;
  /** Markdown, the last assistant text of the turn, at most 64 KiB (then `answer_truncated`). */
  answer: string;
  answer_truncated: boolean;
  status: ExchangeStatus;
  started_at: string;
  duration_ms: number;
  model: string;
  files: string[];
  agents: string[];
  tokens: { input: number; output: number };
  /** null when no cost was reported (subscription agents). */
  cost_usd: number | null;
  task_id?: string;
  removed?: boolean;
  /** The harness stopped (a crash, a kill, a restart) while this turn ran; `status` is `failed`, `answer` what had been written. */
  interrupted?: boolean;
  /** Schema 15: why a failed turn failed (the catalogue's code, message and hint); absent otherwise and on older records. */
  error?: { code: string; message: string; hint?: string };
  /** A turn that did not complete (failed, stopped, interrupted): whether text it had written stays in the conversation; absent on a completed or forgotten exchange. */
  kept_text?: boolean;
};
export type MemorySessionDetail = { session: MemorySession; exchanges: MemoryExchange[] };

// --- Project sessions -----------------------------------------------------------------------------------------
export type ProjectSessionKind = "main" | "agent";
/** `queued` (schema 15): a main session whose message waits for a free slot under the running caps. */
export type ProjectSessionState = "working" | "waiting" | "queued" | "idle" | "failed" | "stopped";
/**
 * A session of the project: a conversation with the orchestrator (`main`) or the session of one sub-agent (`agent`,
 * `parent_session_id` = the main session whose turn spawned it, `turn_id` = that turn's request, 0/absent when the data
 * did not say). Exactly one main session is `current`: what the project's composer writes to.
 */
export type ProjectSession = {
  id: string;
  kind: ProjectSessionKind;
  parent_session_id?: string;
  agent_id?: string;
  turn_id?: number;
  title: string;
  state: ProjectSessionState;
  model: string;
  started_at: string;
  last_activity_at: string;
  /** Exchanges that were not forgotten (main sessions; 0 for an agent session). */
  exchanges: number;
  /** Agent sessions a main session started. */
  children: number;
  current: boolean;
  /** Parallel sessions (schema 15): the main session that takes what is sent to the project without a session (`current` is its old name). */
  default?: boolean;
  archived: boolean;
  /** The summary a `/clear` wrote when it ended this main session. */
  summary?: string;
  /** Parallel sessions, main sessions only: its root agent, workspace, memory mode, mode ("" = the project's), queue and what waits for the person. */
  root_agent_id?: string;
  workspace?: { id: string; kind: "shared" | "worktree"; title: string; branch?: string };
  memory?: "on" | "read" | "off";
  memory_inherited?: boolean;
  mode?: string;
  /** Whether the session's active mode is enforced natively by an ACP agent or by Octo. */
  mode_enforcement?: ModeEnforcement;
  /** Modes advertised for this session (built-ins, ACP native modes, and active mods). */
  available_modes?: SessionModeInfo[];
  queued?: number;
  queue_paused?: boolean;
  needs_you?: boolean;
  pending_approvals?: number;
  pending_inputs?: number;
  /** Parallel sessions: the summary of the session's declared plan (coordination, phase 4). */
  plan_summary?: string;
  /**
   * A message can be sent now. Main session: it is the current one (its messages go through `sendOrQueueMessage`);
   * agent session: `messageSession` is accepted (steered while it runs, continued after it finished).
   */
  can_message: boolean;
  /** Why not, for a disabled composer. `code`: `not_current`, `steer_unsupported`, `not_running`, `not_continuable`, `builtin_loop_unavailable`. */
  message_blocked?: { code: string; message: string };
};
export type WorkspaceFolder = {
  workspace_id: string;
  folder_id: string;
  folder_label?: string;
  path: string;
  repo_root?: string;
  branch?: string;
  base_branch?: string;
  base_commit?: string;
  shared: boolean;
};
export type Workspace = {
  id: string;
  kind: "shared" | "worktree";
  title: string;
  state: string;
  branch?: string;
  base_branch?: string;
  carry_changes?: boolean;
  created_at: string;
  removed_at?: string;
  folders: WorkspaceFolder[];
};
/** A local branch (`GET /branches`; the same shape as the review's branch list). `ahead`/`behind` are against HEAD. */
export type GitBranch = {
  name: string;
  current: boolean;
  ahead: number;
  behind: number;
  commit: { sha: string; subject: string; author?: string; date: string };
};
/** One repository of a workspace's folders (`GET /branches`, UI decision 98). */
export type RepoBranches = {
  /** The first project folder in this repository (its id and label); `folders`: the labels of every one. */
  folder_id: string;
  folder: string;
  folders: string[];
  repo_root: string;
  repo_name: string;
  /** The checked-out branch; "" on a detached HEAD (`detached`, `head` = the short commit). */
  branch: string;
  detached: boolean;
  head: string;
  /** Tracked files with uncommitted changes (a switch is refused while > 0). */
  dirty_files: number;
  /** A chunk: current first (when it matches `q`), then by last commit; `total` counts every match. */
  branches: GitBranch[];
  total: number;
  next_offset?: number;
  truncated?: boolean;
};
/** `GET /v1/projects/{pid}/branches`. Non-git folders are left out; `repos: []` when none is in git. */
export type BranchesResult = { workspace: string; running_sessions: number; repos: RepoBranches[] };
export type BranchesParams = { folder?: string; workspace?: string; q?: string; offset?: number; limit?: number };
/** `POST /v1/projects/{pid}/branches/switch`: the main checkout only; `create` makes the branch from the current one. */
export type SwitchBranchInput = { branch: string; folder?: string; create?: boolean };
export type MoveToWorktreeInput = { branch?: string; base_ref?: string; carry_changes?: boolean };
export type MoveToWorktreeResult = { session: ProjectSession; workspace: Workspace };
/** `GET /v1/sessions` (parallel sessions): a main session of any project, with its project. */
export type GlobalSession = ProjectSession & { project_id: string; project_name: string };
export type AllSessionsParams = { kind?: ProjectSessionKind; state?: ProjectSessionState; archived?: boolean | "all"; limit?: number; before?: string };
/** `POST /sessions` (parallel sessions, section 8). */
export type NewSessionInput = {
  title?: string;
  workspace?: { kind: "shared" } | { kind: "worktree"; branch?: string; base_ref?: string; carry_changes?: boolean } | { id: string };
  memory?: "project" | "on" | "read" | "off";
  model?: string;
  mode?: string;
  make_default?: boolean;
  /** The first message, sent at once. */
  text?: string;
  /** With `clear: true`: `/clear` of that session (absent: the default). */
  from_session_id?: string;
  clear?: boolean;
};
/** What `POST /sessions` (and `POST /sessions/{sid}/clear`) answers: the new session and, with `text`, where that went. */
export type CreatedSession = { session: ProjectSession; message?: Message; queued?: QueuedMessage; waiting_for?: "turn" | "slot" };
export type SessionsParams = { kind?: ProjectSessionKind; state?: ProjectSessionState; archived?: boolean | "all"; limit?: number; before?: string };
export type ProjectSessionDetail = {
  session: ProjectSession;
  /** A main session's requests and answers (the memory exchange shape). */
  exchanges: MemoryExchange[];
  /** The agent sessions a main session started, oldest first. */
  children: ProjectSession[];
  /** An agent session's agent row (task, result, usage). */
  agent?: Agent;
};
/** `steered`: a running built-in agent takes the text at its next tool boundary; `continued`: a finished agent runs again with it. */
export type SessionMessageResult = { outcome: "steered" | "continued"; session: ProjectSession };
export type MemorySessionsParams = { limit?: number; before?: string };
export type DeleteAllSessionsResult = { deleted_sessions: number; projects: number };
export type ImportableSession = {
  provider: string;
  provider_label: string;
  id: string;
  title: string;
  cwd: string;
  model: string;
  started_at: string;
  updated_at: string;
  message_count: number;
  exchange_count: number;
  preview: string;
  already_imported: boolean;
  matched_project_id?: string;
  matched_project_name?: string;
};
export type ImportSessionRef = { provider: string; id: string };
export type ImportSessionsResult = { imported: ProjectSession[]; skipped: number };
