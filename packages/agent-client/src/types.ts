import type { CommandFinishedEvent, CommandOutputEvent, CommandStartedEvent, ProjectCommand, ReviewConfig, ReviewConfigInput } from "./commands";
import type { ReviewListUpdatedEvent, ReviewUpdatedEvent, ReviewWorkspace, ReviewWorkspaceEvent } from "./review";
import type { FileChange, QueuedMessage } from "./typesChanges";
import type { Approval, ApprovalDecision, ApprovalRuleCreatedEvent, ApprovalRuleDeletedEvent, FormValue, InputRequest } from "./typesForms";
import type { Task, TaskFact } from "./typesMemory";
import type { Plan } from "./typesParity";
import type { SessionModeUpdatedEvent } from "./typesModes";
import type { ProjectSession, Workspace } from "./typesSessions";

/** A button the UI can offer for a failure (decision 94b); an absent `action` means none. */
/** `use_worktree`: a refused branch switch of the main checkout; the UI offers "Start in a worktree from <branch>" (UI decision 98). */
export type ErrorAction = "recheck_provider" | "connect_provider" | "retry" | "open_settings" | "update_agent" | "use_worktree" | "switch_account";

/** The optional parts of a failure beside its plain one-sentence message. `details` is technical text (a fold). */
export type ErrorFields = {
  hint?: string;
  command?: string;
  action?: ErrorAction;
  details?: string;
};

/** A failure or notice in structured form (`Provider.problem`, `TurnFinishedEvent.notice`). */
export type ErrorInfo = ErrorFields & { message: string };

export type ShellKind = "desktop" | "web" | "ios" | "vscode";

export type AgentBridgeConfig = {
  baseUrl: string;
  shell: ShellKind;
};

export const DEFAULT_BRIDGE_URL = "http://127.0.0.1:8790";

export type Tier = "fast" | "balanced" | "deep";
export type AgentStatus = "idle" | "running" | "completed" | "failed" | "cancelled";
/** How an Octo router treats the tier hint: auto (may go lower or higher), ceiling (never above), fixed (the hint's tier). */
export type TierPolicy = "auto" | "ceiling" | "fixed";
/**
 * A model setting that names an ACP agent instead of a Messages API model:
 * `acp:<agent-id>` or `acp:<agent-id>/<model>`. Valid for `orchestrator` (the
 * orchestrator then runs as an ACP session) and for the tiers (`spawn_agent`
 * with that tier starts that agent). The harness answers 400 for an unknown or
 * unavailable agent; the orchestrator agent's `model` reads the same form.
 */
export type AcpModelRef = `acp:${string}`;
export type Models = {
  /** A Messages API model id, or an {@link AcpModelRef}. */
  orchestrator: string;
  fast: string;
  balanced: string;
  deep: string;
  tier_policy?: TierPolicy;
  /** Model for side questions; absent means the fast tier. Cannot be cleared once set. */
  side?: string;
  /** Tool-less judge model for Autopilot mode; absent means automatic selection. Send `"auto"` in an update to clear it. */
  judge?: string;
  /** Ollama model tag used when completion is `"small"`. */
  small?: string;
  /**
   * Model of the editor's inline completion: `"small"` (dedicated Ollama small tier), `"ollama:<tag>"`, a Messages API model id, or a tier (`fast`, `balanced`, `deep`); absent
   * means the feature is off. Send `"off"` in an update to clear it. Never an ACP agent (400).
   */
  completion?: string;
  /**
   * Restricts and orders what a delegation with tier `auto` may choose from: `fast`, `balanced`, `deep` or
   * `acp:<id>[/<model>]`. Absent or empty: every API tier and every ready ACP agent. Send `[]` to clear.
   */
  auto_candidates?: string[];
  /**
   * Opt-in ordered backup models/agents tried during the same turn when the orchestrator hits a plan usage
   * limit (max 4 entries). Absent or empty: disabled (never switches automatically). Send `[]` to clear.
   */
  limit_fallback?: string[];
};
export type Folder = { id: string; label: string; path: string };

/** Parity B3: `agent` acts, `autopilot` adds a tool-less judge for follow-ups and input forms, `ask` answers read-only, `plan` answers with a plan to approve. */
export type ProjectMode = "agent" | "autopilot" | "ask" | "plan";

export type ProjectInput = {
  name: string;
  /** Parity B3: the project's default mode (a message may override it for one turn). */
  mode?: ProjectMode;
  description?: string;
  instructions?: string;
  folders?: { path: string; label?: string }[];
  models?: Partial<Models>;
  /**
   * For a harness that still refuses a model of a logged-out agent (422 `model_unavailable` with `can_force`): accept it
   * anyway. The current harness never refuses and ignores this.
   */
  force_unverified?: boolean;
  max_depth?: number;
  /** Spend cap in USD (> 0); null removes it (PATCH only). */
  budget_usd?: number | null;
  /** v7: `supervised` asks before writes, commands and ACP permission requests; `accept_edits` skips prompts for edits/writes; `full` never asks. */
  access?: AccessMode;
  /** M2: how the orchestrator's context is built; fields left out keep their value (PATCH merges). */
  memory?: Partial<MemorySettings>;
  /** Decision 68: the project's named commands; a PATCH replaces the whole list (validated: 400 `invalid_request`). */
  commands?: ProjectCommand[];
  /** Review configuration; a PATCH replaces it as a whole (400 `invalid_request` when invalid). */
  review?: ReviewConfigInput;
  /** Parallel sessions: max_running, default_workspace, coordination (PATCH merges). */
  session_settings?: Partial<SessionSettings>;
  /** Parity B2: `"off"` (default) or `"on"`: agents get web_fetch only when on. */
  network?: "off" | "on";
  /** Parity B2: web_fetch may reach private and loopback addresses. */
  network_private?: boolean;
  /** Code Mode: expose a single sandboxed `run_code` TypeScript tool instead of individual tool definitions (off by default). */
  code_mode?: boolean;
};

/** Whether the project remembers automatically: `off` asks before saving; `allow` saves; `review` asks on each item; `blocked` disables memory. */
export type AutoMemoryMode = "off" | "allow" | "review" | "blocked";
/** Project memory setting (M2). `full` sends the whole transcript (the default); `window` assembles the context from blocks with caps. */
export type MemorySettings = { context: "full" | "window"; recent_exchanges: number; auto_memory?: AutoMemoryMode };

/** Access mode of a project (v7 approvals). */
export type AccessMode = "supervised" | "accept_edits" | "full";

/** What a project asks of the user (harness 0.2+): `failed` after a failed turn (the error is on the orchestrator's agent). */
export type ProjectAttentionKind = "none" | "needs_you" | "failed";

/** A model a project stores whose provider cannot run it now (`GET /v1/projects/{id}`; reading never fails because of it). */
export type ModelIssue = { field: string; model: string; provider: string; reason: string };

export type ProjectSummary = {
  id: string;
  name: string;
  description: string;
  /** "unavailable": the project's saved data cannot be opened (damaged, unreadable, newer schema); `error` says why. */
  status: "idle" | "running" | "unavailable";
  folder_count: number;
  agent_count: number;
  created_at: string;
  updated_at: string;
  /** v7: an approval, a form or a plan to approve waits for the user (a turn that waits is still `running`). */
  needs_you?: boolean;
  pending_approvals?: number;
  pending_inputs?: number;
  /** "needs_you" while an approval, a form or a plan to approve waits; "failed" when the last turn failed and nothing waits; else "none". */
  attention?: ProjectAttentionKind;
  /** Parallel sessions (schema 15): the project's main sessions (not archived) by live state. */
  sessions?: ProjectSessionsSummary;
  /** With status "unavailable": why the saved data cannot be opened (the file in `details`); otherwise a missing project folder (`folder_missing`). */
  error?: ErrorInfo;
};

/** Parallel sessions: counts of a project's main sessions (absent on an older harness). */
export type ProjectSessionsSummary = { total: number; running: number; queued: number; needs_you: number; failed: number };

/** Parallel sessions: the project's sessions setting (`PATCH /projects/{id}` `session_settings`). */
export type SessionSettings = {
  /** Main sessions of the project running turns at once (1-8, default 3). */
  max_running: number;
  default_workspace: "shared" | "worktree";
  coordination: "workspace" | "project" | "off";
};

export type Project = ProjectSummary & {
  /** Parallel sessions (absent on an older harness). */
  session_settings?: SessionSettings;
  instructions: string;
  folders: Folder[];
  models: Models;
  max_depth: number;
  orchestrator_agent_id: string;
  /** Spend cap in USD; null: none. */
  budget_usd?: number | null;
  /** Last known spend in USD (router report or usage rows); null: unknown. */
  spent_usd?: number | null;
  /** v7: the project's access mode (`supervised` for new projects, `full` for projects that predate approvals). */
  access?: AccessMode;
  /** Parity B3: the project's default mode (absent on a harness that predates modes). */
  mode?: ProjectMode;
  /** Parity B2: `"off"` (default) or `"on"`: agents get web_fetch only when on. */
  network?: "off" | "on";
  /** Parity B2: web_fetch may reach private and loopback addresses. */
  network_private?: boolean;
  /** M2: the memory setting (`context: "full"`, 5 exchanges for projects that predate it). */
  memory?: MemorySettings;
  /** Decision 68: the project's named commands (empty when none; absent on a harness that predates them). */
  commands?: ProjectCommand[];
  /** The review configuration (defaults when none was set; absent on a harness that predates it). */
  review?: ReviewConfig;
  /** RV1.5: the review whose worktree the file tree, editor, search and language server are pointed at; null/absent: the project's folders. */
  review_workspace?: ReviewWorkspace | null;
  /** Stored models whose provider cannot run them now (see {@link ModelIssue}); empty when everything can run. */
  models_unavailable?: ModelIssue[];
  /** Parity B12: whether the orchestrator takes images: true for the built-in loop, what the ACP agent advertised once it ran, null before that. */
  accepts_images?: boolean | null;
  /** Code Mode: expose a single sandboxed `run_code` TypeScript tool instead of individual tool definitions (off by default). */
  code_mode?: boolean;
};

export type Agent = {
  /** Parallel sessions (schema 15): the main session the agent works in (a root agent's own; a sub-agent's root's). */
  session_id?: string;
  /** The latest plan an ACP agent published (absent on a harness that predates plans). */
  plan?: PlanEntry[] | null;
  id: string;
  project_id: string;
  parent_id: string | null;
  depth: number;
  role: string;
  title: string;
  task: string;
  model: string;
  tier: Tier | null;
  status: AgentStatus;
  result: string | null;
  error: string | null;
  /** What to do about `error`, kept apart from its text; null when there is none. */
  error_hint?: string | null;
  spawn_tool_use_id: string | null;
  input_tokens: number;
  output_tokens: number;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  /** Tokens in the agent's context and the window size; null when unknown (the bridge always sends them). */
  context_used?: number | null;
  context_size?: number | null;
  /**
   * The model that answered the agent's newest main-thread request, as reported by an Octo router, and the router
   * tier it chose (`tier` above is the tier the agent was spawned at). null: no router in the path or nothing recorded.
   * Show `served_model` rather than `model` when it is set; `agent.updated` carries a new value when it changes.
   */
  served_model?: string | null;
  routed_tier?: string | null;
  /**
   * The decision for a sub-agent spawned with tier `auto`; all null for an explicit tier. `route_choice` is the
   * candidate that was started (`fast|balanced|deep` or `acp:<id>[/<model>]`, also after a fallback), `route_reason`
   * why (the router's words, or "no router" / "router did not answer: ..." on a fallback), `route_band` the router's
   * difficulty class, `route_request_id` the router's id of the route call.
   */
  route_reason?: string | null;
  route_band?: "easy" | "medium" | "hard" | null;
  route_request_id?: string | null;
  route_choice?: string | null;
};

/** Parity B12: an uploaded image (`POST …/attachments`); `id` is content-addressed (`att_` + 24 hex digits). */
export type Attachment = {
  id: string;
  media_type: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  bytes: number;
  width: number;
  height: number;
  name?: string;
};

export type ContentBlock =
  | { type: "text"; text: string }
  /** Parity B12: an image the user attached; fetch its bytes with `fetchAttachment(projectId, attachment_id)`. */
  | { type: "image"; attachment_id: string; media_type: string; width: number; height: number; name?: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  /**
   * `duration_ms`: how long the call ran, from its start to its result, as the harness timed it (the run card's step times);
   * absent on results stored before tool timings and on calls the harness did not time — never a guess.
   */
  | { type: "tool_result"; tool_use_id: string; content: string; is_error: boolean; duration_ms?: number };

export type Message = {
  id: number;
  agent_id: string;
  role: "user" | "assistant";
  content: ContentBlock[];
  created_at: string;
  /** The reply was cut short (its text is cut): the turn was stopped, its stream broke off, or the harness restarted while it was written. */
  stopped?: boolean;
  /** B11: on a user message that ran an ACP agent's slash command, the command's name (without the slash); `session_report` marks a note of sub-agent results handed to the orchestrator; `autopilot` marks a follow-up authored by the Autopilot judge. */
  command?: string;
  /** Project sessions: the main session an orchestrator message was stored in (absent on a sub-agent's messages). */
  session_id?: string;
};

/** A transcript marker: the history up to and including message `upto_message_id` was replaced by a summary at `at`. */
export type CompactionMarker = {
  upto_message_id: number;
  at: string;
  /** Estimated size of the summary (characters / 4); absent from older harnesses. */
  summary_tokens?: number;
  /** Parity B7: the marker's text ("history compacted"). */
  label?: string;
  /** The user asked for it (`compactNow`); `message_count` is how many messages the summary replaced (manual only). */
  manual?: boolean;
  message_count?: number;
};

/**
 * B11: a transcript marker for `/clear`: a new session starts after message `upto_message_id` (the messages before it stay
 * in the transcript, search and export). Show the transcript from the last marker on, under `label`
 * ("New session · earlier: <title>"). `summary` is what the new session starts from; `summary_source` says who wrote its
 * summary: the fast-tier `model` (built-in loop), the ACP `agent`, or the harness from what is `stored`.
 */
export type ConversationMarker = {
  conversation_id: string;
  upto_message_id: number;
  at: string;
  label: string;
  title: string;
  summary: string;
  summary_source: SummarySource;
};
export type SummarySource = "model" | "agent" | "stored";

/** What `GET .../agents/{aid}/messages` returns: the raw messages plus the compaction and new-session markers. */
export type Transcript = { messages: Message[]; compactions: CompactionMarker[]; conversations?: ConversationMarker[] };

export type ContextPartKey = "system" | "tools" | "notes" | "messages" | "tool_results" | "summary";
export type ContextPart = { key: ContextPartKey; tokens: number };

/**
 * `GET /v1/projects/{pid}/context`: what the agent's next request would contain.
 * `used_tokens` is the last response's reported input (+ cache read/write) when
 * `estimated` is false, else a character-count estimate; `parts` is always an estimate scaled to sum to
 * `used_tokens`. `window_tokens` is null when the model's window is unknown.
 */
export type ContextBreakdown = {
  agent_id: string;
  model: string;
  window_tokens: number | null;
  used_tokens: number;
  estimated: boolean;
  parts: ContextPart[];
  /** Parity B7 (all absent on a harness that predates it). `harness`: measured from the request the built-in loop builds; `agent`: an ACP agent's own report, no categories. */
  source?: "harness" | "agent";
  /** The size `free_tokens` is computed from: the configured window, else the 200,000 default tool-result clearing assumes; null when unknown (an ACP agent that reported none). */
  window?: number | null;
  window_source?: "configured" | "default" | "agent" | "unknown";
  /** Room kept for the answer (built-in loop only). */
  reserved_tokens?: number;
  /** `window - used_tokens - reserved_tokens`, never below 0; null without a window. */
  free_tokens?: number | null;
  /** When the history was last compacted (absent: never). */
  compacted_at?: string;
  /** The same request split for the context button; the tokens sum to `used_tokens`. Empty for `source: "agent"`. */
  categories?: ContextCategory[];
  /** The newest orchestrator request's usage as the model reported it (null before any). */
  last_request?: ContextLastRequest | null;
  /** Parity B12: images in the messages of the next request and their estimated tokens (inside the messages part). */
  images?: number;
  image_tokens?: number;
  /** Decision 88 (all absent on a harness that predates it): rows that could be in the window and are not (memory files; `loaded: false`, `tokens` = what loading would add). */
  not_loaded?: ContextItem[];
  /** Decision 88: the compaction buffer in tokens; 0 when the harness knows none (the router decides when to compact), then show no row. */
  buffer_tokens?: number;
  /** Decision 88: the five largest messages of the conversation (raw estimates of the whole message, overlapping `messages` and `tool_results`; not part of any sum). Largest first. */
  largest_messages?: ContextLargeMessage[];
};

/** One slice of the context window (`GET …/context`, decision 65; parity B7 ids listed in {@link ContextCategoryId}, others possible). */
export type ContextCategoryId =
  | "system"
  | "instructions"
  | "tools"
  | "mcp_tools"
  | "notes"
  | "memory"
  | "agents"
  | "messages"
  | "tool_results"
  | "summary"
  | "current_request"
  /** ACP orchestrators only: what is inside the agent's own window, not itemised. */
  | "agent";
export type ContextCategory = {
  id: ContextCategoryId | (string & {});
  label: string;
  tokens: number;
  /** Decision 88: the rows inside the category, largest first; their tokens add up to `tokens`. Absent on a harness that predates it. */
  items?: ContextItem[];
  /** Decision 88: what the whole category may offer ("compact" on `messages`). */
  actions?: string[];
};
/** Decision 88: one row inside a category (a tool, a file, a block of memory, a kind of message). Tokens are always estimates (`estimated` true). */
export type ContextItem = {
  id: string;
  label: string;
  tokens: number;
  /** Heading to nest the row under: "Harness tools", a tool server's name, a folder label, "Memory", "Memory files". */
  group?: string;
  /** The file the row is (instruction files `<folder label>:<path>`, memory files `/memories/...`). */
  path?: string;
  /** The tool server of an MCP tool (an ACP orchestrator sees the harness's tools as server `octo-harness`). */
  server?: string;
  loaded: boolean;
  /** `"open"` for files. */
  actions?: string[];
  estimated: boolean;
};
/** Decision 88: one of the largest messages; `preview` is at most 80 characters on one line. */
export type ContextLargeMessage = { message_id: number; role: "user" | "assistant"; tokens: number; preview: string };
/** `input` is everything the request read (uncached + cache reads + cache writes), `cached` the cache-read part. */
export type ContextLastRequest = { input: number; cached: number; output: number };

/**
 * Decision 65: the context window as the indicator's popover shows it. `source: "agent"`: the agent manages its own
 * context (only `window` / `used` when it reports them, no categories). Numbers are estimates unless `estimated` is false.
 */
export type ContextOverview = {
  window: number | null;
  used: number;
  free?: number;
  /** Tokens the model keeps for its answer, when it reserves them. */
  reserved?: number;
  /** RFC 3339 of the last compaction; `compacted_turns_ago` says how many turns back when the harness knows. */
  compacted_at?: string;
  compacted_turns_ago?: number;
  source: "harness" | "agent";
  estimated?: boolean;
  categories: ContextCategory[];
  /** Tokens of the latest request: what was read, how much of it from the cache, what came out. */
  last_request?: ContextLastRequest;
};

/** One turn of the project's side conversation. A question and its answer share `side_id`. */
export type SideMessage = {
  id: number;
  side_id: string;
  role: "user" | "assistant";
  text: string;
  created_at: string;
};

/** The 202 body of `POST .../side`: the stored question; the answer arrives as side.* events. */
export type SideStarted = { side_id: string; message: SideMessage };

/**
 * A project note (M5): a Markdown document with front matter. A list (`listNotes`, `note.changed`) carries the
 * front-matter fields and no body; `getNote` returns the body as `content` and the Markdown source as `markdown`.
 * Agents see an index of `title — description` only and open a note when its description says it is relevant.
 */
export type Note = {
  id: string;
  title: string;
  /** One line, at most 200 characters: what agents see of the note until they open it. */
  description: string;
  /** The description was taken from the first line of the body (nobody wrote one). */
  description_auto: boolean;
  tags: string[];
  /** Included whole in every request (at most 3 notes and 2 000 characters together). */
  pinned: boolean;
  /** The body (Markdown). Only in a `getNote` result and in a create/update response; lists leave it out. */
  content?: string;
  /** Characters of the body. */
  size: number;
  author: "user" | "orchestrator";
  created_at: string;
  updated_at: string;
  /** When an agent last opened the note with read_note ("" if never). */
  last_read_at: string;
  read_count: number;
};

/** A note with its body and its Markdown source (front matter and body): the `getNote`, create and update result. */
export type NoteDocument = Note & { content: string; markdown: string };

/** Fields of a new note; `markdown` (front matter and body) replaces them, `title` then only names a source without front matter. */
export type NoteInput = {
  title?: string;
  description?: string;
  tags?: string[];
  pinned?: boolean;
  content?: string;
  markdown?: string;
};

/** Fields of a note to change; `markdown` replaces all of them. An empty `description` asks for the one derived from the body. */
export type NotePatch = NoteInput;

/** The limits the harness enforces on notes (docs/memory.md, M5). */
export const NOTE_LIMITS = { description: 200, pinned: 3, pinnedChars: 2000, indexTokens: 1500 } as const;

/** One line of an ACP agent's plan. */
export type PlanEntry = {
  content: string;
  status: "pending" | "in_progress" | "completed" | (string & {});
  priority: "high" | "medium" | "low" | (string & {});
};

/** What an agent is doing now; `quiet`: nothing at all has arrived from it for a while (label is the agent's name). */
export type ActivityKind = "thinking" | "tool" | "text" | "waiting_approval" | "idle" | "quiet";
export type AgentActivity = { kind: ActivityKind; label: string; tool_use_id?: string };

export type TurnStatus = "completed" | "failed" | "cancelled";

export type AgentCreatedEvent = { type: "agent.created"; seq: number; agent: Agent };
export type AgentUpdatedEvent = { type: "agent.updated"; seq: number; agent: Agent };
export type MessageCreatedEvent = { type: "message.created"; seq: number; message: Message };
/** A stored message changed (a tool call whose input arrived after it was announced). */
export type MessageUpdatedEvent = { type: "message.updated"; seq: number; message: Message };
export type MessageDeltaEvent = { type: "message.delta"; seq: number; agent_id: string; text: string };
export type ToolStartedEvent = {
  type: "tool.started";
  seq: number;
  agent_id: string;
  tool_use_id: string;
  name: string;
  /** When the call started (RFC 3339); absent from older harnesses. */
  started_at?: string;
};
/** An ACP agent's reasoning, streamed; never stored (not in messages, not searchable). */
export type ThinkingDeltaEvent = { type: "message.thinking_delta"; seq: number; agent_id: string; text: string };
/** An ACP agent's whole current plan (each event replaces the previous one). */
export type AgentPlanEvent = { type: "agent.plan"; seq: number; agent_id: string; entries: PlanEntry[] };
/** What an agent is doing now, on every transition (built-in loop and ACP alike). */
export type AgentActivityEvent = { type: "agent.activity"; seq: number; agent_id: string } & AgentActivity;
/** What a `tool_call_update` changed on an ACP tool row; only the fields that changed are present. */
export type ToolUpdatedEvent = {
  type: "tool.updated";
  seq: number;
  agent_id: string;
  tool_use_id: string;
  status?: string;
  title?: string;
  locations?: string[];
  summary?: string;
};
export type ToolFinishedEvent = {
  type: "tool.finished";
  seq: number;
  agent_id: string;
  tool_use_id: string;
  is_error: boolean;
  /** How long the call ran (the stored result carries the same figure); absent from older harnesses. */
  duration_ms?: number;
};
export type NoteChangedEvent = { type: "note.changed"; seq: number; note: Note | null; note_id: string };
export type ProjectUpdatedEvent = { type: "project.updated"; seq: number; project: Project };
export type TurnFinishedEvent = ErrorFields & {
  type: "turn.finished";
  seq: number;
  /** Parallel sessions: the root agent of the session whose turn ended (`session_id` names the session). */
  agent_id?: string;
  status: TurnStatus;
  /**
   * The plain one-sentence message of the failure; for a completed turn with a standing notice it is
   * `warning: <message>` (the notice also comes structured in `notice`).
   */
  error: string | null;
  /** A standing notice of a completed turn (an agent that ran without Octo's tools), in structured form. */
  notice?: ErrorInfo;
  /** True when a Plan mode turn finished with a pending plan ready for user approval. */
  plan_ready?: boolean;
  /** Plan id associated with `plan_ready: true`. */
  plan_id?: string;
};

export type AgentCompactedEvent = {
  type: "agent.compacted";
  seq: number;
  agent_id: string;
  upto_message_id: number;
  summary_tokens?: number;
  at: string;
  /** Parity B7. */
  manual?: boolean;
  message_count?: number;
};

/** Parity B3/B5/B6/B7 events. */
export type PlanCreatedEvent = { type: "plan.created"; seq: number; plan: Plan; suggested_next_modes?: string[] };
export type PlanApprovedEvent = { type: "plan.approved"; seq: number; plan: Plan };
export type ConversationRewoundEvent = { type: "conversation.rewound"; seq: number; message_id: number; request_text: string };
/** A queued message was injected into the running turn at a tool boundary. */
export type MessageSteeredEvent = { type: "message.steered"; seq: number; queue_id: string; text: string };
/** B11: the ACP agent's slash commands (or their pending state) changed: refetch `getSlashCommands`. */
export type SlashCommandsUpdatedEvent = { type: "slash_commands.updated"; seq: number; project_id: string };
/** B11: `/clear` started a new session; the fields are those of `ClearResult`. */
/** Project sessions: a session appeared (a new main session, a sub-agent's session). */
export type SessionCreatedEvent = { type: "session.created"; seq: number; session: ProjectSession };
/** A session's fields changed (state, title, archive, counts), or it was deleted (`deleted: true`, only `session_id`). */
export type SessionUpdatedEvent = { type: "session.updated"; seq: number; session?: ProjectSession; session_id?: string; deleted?: boolean };
/** Another main session became the current one (resume, new session, /clear). */
export type SessionCurrentEvent = { type: "session.current"; seq: number; session_id: string; previous_session_id: string };
/** Parallel sessions: another main session became the default (published before `session.current`, its old name). */
export type SessionDefaultEvent = { type: "session.default"; seq: number; session_id: string; previous_session_id: string };
export type ConversationClearedEvent = {
  type: "conversation.cleared";
  seq: number;
  project_id: string;
  conversation_id: string;
  upto_message_id: number;
  at: string;
  title: string;
  summary: string;
  summary_source: SummarySource;
  /** Memory M4: the memory session the next request joins and the one that ended (absent when none). */
  session_id?: string;
  previous_session_id?: string;
};
/** An agent (or the user) kept an item: show "Remembered: ..." with an undo (`forgetFact(project, task_id, fact.id)`). */
export type FactRememberedEvent = { type: "fact.remembered"; seq: number; task_id: string; fact: TaskFact; turn_id: number; agent_id: string };
export type FactForgottenEvent = { type: "fact.forgotten"; seq: number; task_id: string; fact_id: string };
/** The context report changed (a turn, a compaction, a rewind, a note or an instruction file): refetch `getContext`. */
export type ContextUpdatedEvent = { type: "context.updated"; seq: number; project_id: string };

/** Streamed text of a side answer (only when the harness streams); the final text is in side.done. */
export type SideDeltaEvent = { type: "side.delta"; seq: number; side_id: string; text: string };
export type SideDoneEvent = { type: "side.done"; seq: number; side_id: string; message: SideMessage };
/** The question failed or was cancelled (`error` is "cancelled" when the conversation was cleared); its stored question is gone. */
export type SideErrorEvent = ErrorFields & {
  type: "side.error";
  seq: number;
  side_id: string;
  /** The plain one-sentence message (`cancelled` when the conversation was cleared). */
  error: string;
  /** Parity B13: `no_provider` when nothing could answer; `hint` is what to do (an agent that is not logged in). */
  code?: string;
};
/** Parity B13: the live activity of a side answer, like thinking.delta, agent.activity and tool.* of a turn. */
export type SideThinkingEvent = { type: "side.thinking"; seq: number; side_id: string; text: string };
export type SideActivityEvent = { type: "side.activity"; seq: number; side_id: string; kind: string; label: string; tool_use_id?: string };
export type SideToolEvent = { type: "side.tool"; seq: number; side_id: string; tool_use_id: string; title?: string; kind?: string; status?: string };

export type FileEntry = {
  name: string;
  path: string;
  type: "file" | "dir";
  size: number;
  /**
   * A directory's single-child chain (compact folders; optional, older harnesses omit it): the directories below it while
   * each is the only entry of its parent and a real directory, at most 32 — `src` → `["main", "java", "com"]`.
   */
  chain?: string[];
};
export type FileStat = { folder: string; path: string; size: number; mtime: string };
export type FileContent = FileStat & { content: string };
export type WriteFileInput = {
  folder: string;
  path: string;
  content: string;
  expected_mtime?: string;
  workspace_id?: string;
};

export type FileSearchMode = "name" | "content";
export type FileSearchParams = {
  q: string;
  mode?: FileSearchMode;
  workspaceId?: string;
  limit?: number;
};
export type FileSearchMatch = {
  folder: string;
  path: string;
  line?: number;
  preview?: string;
};
export type FilePathResult = { folder: string; path: string };
export type MkdirInput = { folder: string; path: string; workspace_id?: string };
export type RenameFileInput = { folder: string; from: string; to: string; workspace_id?: string };

export type FileChangedEvent = {
  type: "file.changed";
  seq: number;
  folder: string;
  path: string;
  source: "user" | "agent";
  workspace_id?: string;
};

export type WorkspaceUpdatedEvent = {
  type: "workspace.updated";
  seq: number;
  workspace: Workspace;
};

/**
 * Settings were changed through PUT /v1/settings: the ids that changed, never values. The harness has no global
 * stream, so it arrives on the stream of every project; refetch GET /v1/settings (and /v1/config) when it does.
 */
export type SettingsChangedEvent = { type: "settings.changed"; seq: number; ids: string[] };

/** A file change was recorded (v7): by write_file, ACP fs/write_text_file, or a bash / ACP-turn snapshot. */
export type ChangeRecordedEvent = { type: "change.recorded"; seq: number; turn_id: number; change: FileChange };
export type ApprovalRequestedEvent = { type: "approval.requested"; seq: number; approval: Approval };
export type ApprovalResolvedEvent = { type: "approval.resolved"; seq: number; id: string; decision: ApprovalDecision };
/** A form was opened by `request_input`; it carries the schema only. */
export type InputRequestedEvent = { type: "input.requested"; seq: number; input: InputRequest };
/** A form was answered. `provided` lists the secret fields' ids (never values); `values` the non-secret ones. */
export type InputResolvedEvent = {
  type: "input.resolved";
  seq: number;
  id: string;
  status: "submitted" | "skipped" | "cancelled";
  provided: string[];
  values: Record<string, FormValue>;
};
export type QueueUpdatedEvent = { type: "queue.updated"; seq: number; paused: boolean; messages: QueuedMessage[] };
/**
 * How many approvals and forms wait for the user. `state` is present when a turn started or ended: `failed` (with the
 * `error`) after a failed turn, `none` when a retry starts; events without it leave the last state unchanged.
 */
export type ProjectAttentionEvent = ErrorFields & {
  type: "project.attention";
  seq: number;
  needs_you: boolean;
  approvals: number;
  inputs: number;
  state?: "none" | "failed";
  /** The plain one-sentence message of the failure (decision 94b); `hint`, `command`, `action`, `details` come with it. */
  error?: string;
  /** Parallel sessions: what waits for the person, per main session. */
  sessions?: { session_id: string; needs_you: boolean; approvals: number; inputs: number; failed: boolean }[];
};

/**
 * What can run a model changed (a login probe result, a key, a router, the models an agent advertised). Delivered on
 * every project stream, like `settings.changed`; refetch `listProviders` when it arrives.
 */
export type ProvidersUpdatedEvent = { type: "providers.updated"; seq: number; connected: number };
/** Names (never values) of secrets that were stored or deleted. */
export type SecretsChangedEvent = { type: "secrets.changed"; seq: number; names: string[] };

/** A task record was created or changed (M1); `deleted` says an auto-opened record was merged into another task. */
export type TaskUpdatedEvent = { type: "task.updated"; seq: number; task?: Task; task_id?: string; deleted?: boolean };
/** A memory file was written, deleted or renamed. */
export type MemoryUpdatedEvent = {
  type: "memory.updated";
  seq: number;
  /** A memory file (files events only). */
  path?: string;
  deleted?: boolean;
  renamed_from?: string;
  /** M4: an exchange was recorded or forgotten in this session. */
  session_id?: string;
  exchange_id?: string;
  /** M4: the session ended (`clear`, `rewind`). */
  session_boundary?: string;
};

/**
 * Parallel sessions (schema 15): every event about a session's work carries the main session it belongs to (`message.*`,
 * `tool.*`, `agent.*`, `turn.finished`, `queue.updated`, `approval.*`, `input.*`, `context.updated`, `plan.*`,
 * `conversation.*`); absent from an older harness and from project-wide events.
 */
export type BridgeEvent = AnyBridgeEvent & { session_id?: string };

type AnyBridgeEvent =
  | AgentCreatedEvent
  | AgentUpdatedEvent
  | MessageCreatedEvent
  | MessageUpdatedEvent
  | MessageDeltaEvent
  | ToolStartedEvent
  | ToolFinishedEvent
  | ThinkingDeltaEvent
  | AgentPlanEvent
  | AgentActivityEvent
  | ToolUpdatedEvent
  | NoteChangedEvent
  | ProjectUpdatedEvent
  | FileChangedEvent
  | TurnFinishedEvent
  | AgentCompactedEvent
  | PlanCreatedEvent
  | PlanApprovedEvent
  | ConversationRewoundEvent
  | MessageSteeredEvent
  | ContextUpdatedEvent
  | SlashCommandsUpdatedEvent
  | ConversationClearedEvent
  | SessionCreatedEvent
  | SessionUpdatedEvent
  | SessionCurrentEvent
  | SessionDefaultEvent
  | SessionModeUpdatedEvent
  | WorkspaceUpdatedEvent
  | FactRememberedEvent
  | FactForgottenEvent
  | SideDeltaEvent
  | SideDoneEvent
  | SideErrorEvent
  | SideThinkingEvent
  | SideActivityEvent
  | SideToolEvent
  | SettingsChangedEvent
  | ChangeRecordedEvent
  | ApprovalRequestedEvent
  | ApprovalResolvedEvent
  | ApprovalRuleCreatedEvent
  | ApprovalRuleDeletedEvent
  | InputRequestedEvent
  | InputResolvedEvent
  | QueueUpdatedEvent
  | ProjectAttentionEvent
  | SecretsChangedEvent
  | ProvidersUpdatedEvent
  | TaskUpdatedEvent
  | MemoryUpdatedEvent
  | ReviewUpdatedEvent
  | ReviewListUpdatedEvent
  | ReviewWorkspaceEvent
  | CommandStartedEvent
  | CommandOutputEvent
  | CommandFinishedEvent;

export type BridgeEventType = BridgeEvent["type"];

/** `api`: the built-in Messages loop; `router`: a detected Octo router; `agent`: an ACP agent of a plugin; `ollama`: local Ollama small completion tier. */
export type ProviderKind = "api" | "router" | "agent" | "ollama";
/** `error` is reserved for a provider that is set up but failing; the harness does not report it yet. */
/** `not_supported`: the agent's CLI cannot work with Octo (manifest `unsupported`); `reason` says why, there is nothing to connect. */
/** `not_running`: a provider served from a URL (Ollama, the API on a local base URL) where nothing answers; `problem` says how to start it. */
export type ProviderState = "ready" | "not_connected" | "not_logged_in" | "not_installed" | "not_supported" | "not_running" | "error";
/**
 * Where a model came from: `catalogue` (the built-in loop's tiers), `manifest` (the plugin lists it), `advertised`
 * (the agent said so in a session), `command` (the manifest's models command printed it), `custom` (a name the user
 * typed for the agent).
 */
export type ProviderModelSource = "catalogue" | "manifest" | "advertised" | "command" | "custom";

export type ProviderModel = {
  id: string;
  label: string;
  source: ProviderModelSource;
  /** RFC 3339: when an agent last advertised this model. */
  seen_at?: string;
  /** The agent's latest session did not advertise it any more; it is kept, not dropped. */
  stale?: boolean;
};

export type Provider = {
  /** `api`, `opencode-api`, `router`, or the ACP agent's id (also the `<id>` of `acp:<id>[/<model>]`). */
  id: string;
  kind: ProviderKind;
  label: string;
  state: ProviderState;
  /** Why it is not ready, one plain sentence ("GitHub Copilot is not logged in."); empty when ready. */
  reason: string;
  /** `reason` in structured form (hint, command, action, details) while the provider is not ready. */
  problem?: ErrorInfo;
  /** One line on how to install the agent; empty when not known. */
  install_hint: string;
  /** One line on how to log in or connect; empty when not known. */
  login_hint: string;
  models: ProviderModel[];
  /** The model used when none is named; empty when unknown. */
  default_model: string;
  /** A flat-rate subscription: no per-token charge at the margin. */
  flat_rate: boolean;
  /** Agents: when the harness last looked for the agent's models (RFC 3339), found or not. */
  models_refreshed_at?: string;
  /** Agents / OpenCode API: why the last look failed (one plain sentence); absent when it worked. Not an error of the provider. */
  models_error?: string;
  /** `models_error` in structured form; the technical text is in its `details`. */
  models_problem?: ErrorInfo;
  /** Agents: the manifest's remark on its model list (where it comes from, how far to trust it). */
  models_note?: string;
  /** Agents / OpenCode API: any model name may be chosen, listed or not (`acp:<id>/<anything>`, `opencode:<anything>`). */
  accepts_custom_model?: boolean;
  /**
   * Agents: `ok` the login probe succeeded; `not_logged_in` it positively said so (state `not_logged_in`);
   * `unchecked` there is no probe, or it failed to run, timed out or printed something unexpected (state `ready`:
   * the agent can be chosen).
   */
  login?: "ok" | "not_logged_in" | "unchecked";
  /**
   * Ollama, and the API on a local base URL: `ok` its server answered a probe (cached: 15 s when down, a minute when up;
   * `POST /v1/providers/{id}/recheck` probes now), `not_running` it did not (state `not_running`), `unchecked` not probed.
   */
  reach?: "ok" | "not_running" | "unchecked";
  /** Agents: the model used when `acp:<id>` names none ("" or absent: the agent's own default). */
  preferred_model?: string;
  /** Agents: the launch command is not verified (the plugin says so); the UI shows a dim "Experimental" after the name. */
  experimental?: boolean;
  /** Agents: the model per delegation tier ("" = the agent's default); prefilled from the manifest's hints. */
  roles?: ProviderRoles;
  /** Agents: with `experimental`, what is known: the launch command comes from the agent's documentation and has not been run with Octo. */
  experimental_note?: string;
  /**
   * Agents that take more accounts (manifest `accounts`): the variable that points the CLI at another config and login
   * folder (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`). Absent for an agent without accounts and on an account's own entry.
   */
  account_env?: string;
  /** With `account_env`: the folder the agent's own entry uses (`~/.claude`); absent when the manifest does not say. */
  account_default?: string;
  /** An account's own entry (id `<agent>@<account>`): the agent it is an account of. */
  account_of?: string;
  /** With `account_of`: the account's id, name and folder (the value of the agent's `account_env`). */
  account_id?: string;
  account_label?: string;
  account_dir?: string;
  /** An account's own entry: Octo created its folder, so removing the account can delete it (`delete_folder`). */
  account_owned?: boolean;
  /** With `account_env`: the manifest's note shown beside the accounts. */
  account_note?: string;
  /** Agents without `account_env`: why the agent keeps one login only ("One account only: <reason>"). */
  account_unsupported?: string;
  /** With `account_env`: the name the user gave the agent's own login (`PATCH .../account`); absent while it has none. */
  account_default_label?: string;
  /** Agents: the ways to log this agent in (`POST /v1/providers/{id}/login` takes the id as `method`). */
  login_methods?: LoginMethod[];
  /** Agents: the terminal command that logs this account in (fallback when the login terminal is not used). */
  login_command?: string;
  /** Agents: the account's plan limit was reached (until `resets_at`, when known). */
  limit?: ProviderLimit;
};

/** `POST /v1/providers/{id}/accounts`: a name and the folder the CLI keeps this login in; `id` is made from the name when absent. */
export type AgentAccountInput = { label: string; config_dir: string; id?: string };

/** A way to log in: `id` goes to the login route as `method`. */
export type LoginMethod = { id: string; label: string };

/** A reached plan limit (RFC 3339 times). */
export type ProviderLimit = { reached_at: string; resets_at?: string };

/** The model an agent uses for a delegation decided fast / balanced / deep; "" means the agent's own default. */
export type ProviderRoles = { fast: string; balanced: string; deep: string };

/** `PUT /v1/providers/{id}/prefs`: every field optional; roles are merged key by key, "" resets one to the default. */
export type ProviderPrefs = { preferred_model?: string; roles?: Partial<ProviderRoles> };

/** The models a new project gets when the request names none; empty strings when nothing is ready. */
export type SuggestedModels = { orchestrator: string; fast: string; balanced: string; deep: string };

/** `GET /v1/providers`: what can run a model now. API first, then the router (when detected), then agents. */
export type ProvidersResponse = {
  /** How many providers are `ready`. */
  connected: number;
  suggested: SuggestedModels;
  providers: Provider[];
};

export type BridgeConfig = {
  default_models: Models;
  default_max_depth: number;
  /** An Octo router was detected behind the harness's base URL. */
  router?: boolean;
  /** Capabilities the router announced (autoroute, route_hints, result_headers, budget_key). */
  router_capabilities?: string[];
  /** The router announced `route_api`: spawn_agent defaults to tier `auto` and the router chooses who does a task. */
  route_api?: boolean;
  /** `POST /v1/fs/pick-folder` can open the operating system's folder chooser on this machine (show "Browse..."). */
  pick_folder?: boolean;
  /** ACP agents that can run a project's orchestrator (or a tier): the valid `acp:` settings. */
  acp_orchestrators?: AcpOrchestratorChoice[];
  /**
   * Whether the harness's own Messages-API loop can run: false while no API key and no router is configured. Anything
   * that needs it then fails with `reason`; ACP agents are unaffected.
   */
  builtin_loop?: BuiltinLoopStatus;
  /**
   * What a project without an orchestrator of its own runs on right now: `acp:<id>` of the first available, logged-in
   * agent while the built-in loop is unavailable, else the default orchestrator model.
   */
  default_orchestrator?: string;
  /** Live process-wide feature flags (`auto_memory`, ...). */
  features?: Record<string, boolean>;
};

export type BuiltinLoopStatus = {
  available: boolean;
  /** Present when `available` is false. */
  reason?: string;
};

export type AcpOrchestratorChoice = {
  /** The setting itself, `acp:<id>`; append `/<model>` to pick a model. */
  value: AcpModelRef;
  /** The plugin agent id. */
  id: string;
  label: string;
  /** Models the manifest lists; empty means any model id is accepted. */
  models: string[];
  default_model?: string;
};

export type PluginLanguageServer = {
  id: string;
  label: string;
  languages: string[];
  available: boolean;
};
export type PluginAgent = {
  id: string;
  label: string;
  available: boolean;
  /** Result of the manifest's login probe; null (or absent) when there is no probe or no result yet. */
  logged_in?: boolean | null;
  /** Models the manifest lists for spawn_agent's `model`; empty or absent when it lists none. */
  models?: string[];
  default_model?: string;
  /** One-line login instruction from the manifest. */
  hint?: string;
  /** The terminal command that logs the agent in (manifest `auth.command`); absent when none is known. */
  login_command?: string;
  /** Why `available` is false (a required command is missing); absent when available. */
  unavailable_reason?: string;
  /** One-line instruction for installing the agent (manifest `install`); absent when the manifest has none. */
  install_hint?: string;
  /** The manifest says the agent runs on a flat-rate subscription (flatRate; false when absent). */
  flat_rate?: boolean;
  /** Some token counts in the bucket are the harness's estimate (an ACP agent reported none). */
  tokens_estimated?: boolean;
  /** Difficulty bands the manifest says the agent suits (strengths); absent when none. */
  strengths?: ("easy" | "medium" | "hard")[];
  /** An account's own entry (`<agent>@<account>`): the agent it is an account of, and the account's name. */
  account_of?: string;
  account_label?: string;
  /** The ways to log this agent in. */
  login_methods?: LoginMethod[];
  /** The account's plan limit, while reached. */
  limit?: ProviderLimit;
  /** The launch command is not verified (the plugin says so). */
  experimental?: boolean;
};
export type PluginToolServer = { url: string };

export type Plugin = {
  name: string;
  version: string;
  description: string;
  language_servers: PluginLanguageServer[];
  agents: PluginAgent[];
  tool_servers: PluginToolServer[];
  errors: string[];
  /** True for a plugin embedded in the harness binary (absent otherwise). */
  builtin?: boolean;
};

export type LanguageServerInfo = {
  id: string;
  label: string;
  languages: string[];
  available: boolean;
};

export type LanguageServerExit = { code: number; reason?: string };
export type LanguageServerFolder = { uri: string; name: string };

export type LanguageServerSession = {
  rootUri: string;
  workspaceFolders: LanguageServerFolder[];
  send(message: unknown): Promise<void>;
  onMessage(cb: (message: unknown) => void): () => void;
  onExit(cb: (info: LanguageServerExit) => void): () => void;
  close(): Promise<void>;
};

export type UsageGroup = "day" | "model" | "project" | "agent";

/** `from`/`to` are RFC 3339 or YYYY-MM-DD (UTC; `to` exclusive); default is the last 30 days, grouped by day. */
export type UsageParams = {
  from?: string;
  to?: string;
  group?: UsageGroup;
  /** Narrows the report to one project id. */
  project?: string;
};

export type UsageBucket = {
  /** Day (YYYY-MM-DD), model id, project id or agent id. */
  key: string;
  /** Same as key for day and model; the project name or the agent role otherwise. */
  label: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  requests: number;
  /**
   * Money spent: reported plus estimated cost. 0 (never null) for a bucket of flat-rate usage only; null when an API
   * request in the bucket has no known cost. Real shapes: `fixtures/usage.*.json`, written by the harness's contract test.
   */
  cost_usd: number | null;
  /** True when any part comes from the harness's price table. */
  cost_estimated: boolean;
  /**
   * What flat-rate (subscription) agents' usage would have cost by their own figures. Not spent and
   * not in `cost_usd`; show it as "≈ $x on your subscription". Null or absent when there is none.
   */
  subscription_equivalent_usd?: number | null;
  /** The bucket holds flat-rate (subscription) usage and nothing else. A bucket with both has it false and both figures. */
  flat_rate?: boolean;
};

export type UsageReport = {
  from: string;
  to: string;
  group: UsageGroup;
  buckets: UsageBucket[];
  total: UsageBucket;
};

export type LimitKind = "requests" | "tokens" | "input_tokens" | "output_tokens";

export type Limit = {
  /** Host of the harness's base URL, e.g. "api.anthropic.com". */
  provider: string;
  /** Model of the response the headers came with. */
  model: string;
  kind: LimitKind;
  limit: number | null;
  remaining: number | null;
  /** RFC 3339; duration resets are converted using observed_at. */
  resets_at: string | null;
  observed_at: string;
};

/** How a setting is edited: `secret` is write-only (never returned), `model` is a model id or an {@link AcpModelRef}. */
export type SettingKind = "secret" | "text" | "bool" | "model" | "list";
export type SettingGroup = "keys" | "models" | "router" | "advanced";
/**
 * Where the effective value comes from. `environment` and `flag` win over the settings file, so such a setting is
 * shown with `editable: false`.
 */
export type SettingSource = "file" | "environment" | "flag" | "default";
export type SettingValue = string | boolean | string[];

export type Setting = {
  /** The variable name in `harness.env`. */
  id: string;
  kind: SettingKind;
  label: string;
  group: SettingGroup;
  /** Absent for secrets and for a text or list setting that is not set. bool: boolean, list: string[], else string. */
  value?: SettingValue;
  /** A value exists (in the file or the environment). For a secret this is all there is to know besides `hint`. */
  set?: boolean;
  /** A secret: "…" and its last four characters (only for a long secret). Otherwise a one-line help text. */
  hint?: string;
  /** Why the setting is locked, when not obvious (for example "set by the app while the bundled router is on"). */
  note?: string;
  source: SettingSource;
  /** `now`: takes effect without a restart. `restart`: the harness (and the shell's sidecars) must be restarted. */
  applies: "now" | "restart";
  editable: boolean;
};

export type SettingsView = {
  settings: Setting[];
  /** Ids written in this process's lifetime whose new value is not applied yet. */
  restart_required: string[];
};

/** Everything is validated before anything is written; `set` of a text or list setting to "" / [] removes it. */
export type SettingsUpdate = {
  set?: Record<string, SettingValue>;
  /** Removes the line: the setting returns to its default. */
  unset?: string[];
};

/** The setting ids, as written in `harness.env`. The router ones are read by the desktop shell, not by the harness. */
export const SETTING_IDS = {
  anthropicApiKey: "ANTHROPIC_API_KEY",
  opencodeApiKey: "OPENCODE_API_KEY",
  opencodeBaseUrl: "OPENCODE_BASE_URL",
  opencodeSdk: "OPENCODE_SDK",
  routerUpstreamKey: "OCTO_ROUTER_UPSTREAM_KEY",
  modelOrchestrator: "HARNESS_MODEL_ORCHESTRATOR",
  modelFast: "HARNESS_MODEL_FAST",
  modelBalanced: "HARNESS_MODEL_BALANCED",
  modelDeep: "HARNESS_MODEL_DEEP",
  modelCompletion: "HARNESS_MODEL_COMPLETION",
  completionMode: "HARNESS_COMPLETION_MODE",
  ollamaBaseUrl: "HARNESS_OLLAMA_BASE_URL",
  routerEnabled: "OCTO_ROUTER_ENABLED",
  routerBaseUrl: "OCTO_ROUTER_BASE_URL",
  childEnvAllow: "HARNESS_CHILD_ENV_ALLOW",
  acpTrace: "HARNESS_ACP_TRACE",
  featureAutoMemory: "HARNESS_FEATURE_AUTO_MEMORY",
  delegationEscalateOnFailure: "HARNESS_DELEGATION_ESCALATE_ON_FAILURE",
} as const;

export * from "./typesChanges";
export * from "./typesParity";
export * from "./typesForms";
export * from "./typesMemory";
export * from "./typesSessions";
export * from "./typesContext";
export * from "./typesModes";
