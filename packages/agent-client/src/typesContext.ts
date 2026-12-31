// Context receipts (M2) and account helpers. Re-exported from types.ts.

// --- M2: context receipts -------------------------------------------------------------------------------------

/** One block of what the orchestrator's first request of a turn carried. */
export type ReceiptBlock = {
  /** memory_index, open_tasks, recent_window, facts, current_turn (window mode); history (full mode); changed_tasks (a live ACP session). */
  name: string;
  /** The harness's estimate (four characters a token). */
  tokens: number;
  /** The block's cap in tokens; 0 for none. */
  cap: number;
  count: number;
  /** What was included: file paths, task ids, the first message id of each recent exchange, fact ids ("task/fact"), message ids. */
  ids: string[];
};
/** `GET .../turns/{id}/context`: what the orchestrator had in front of it in a turn (id = its user message). */
export type ContextReceipt = {
  turn_id: number;
  mode: "full" | "window";
  recent_exchanges: number;
  blocks: ReceiptBlock[];
  total_tokens: number;
  caps_total: number;
  message_count: number;
  /** Tool results replaced by stubs in this turn's requests. */
  cleared_calls: number;
  created_at: string;
};

/** Body of `POST .../complete`: the text around the cursor (prefix at most 6 000 chars, suffix 2 000; cut on lines). */
export type CompletionRequest = {
  path: string;
  /** Folder label; absent means the first folder. Only used to look at the file's size. */
  folder?: string;
  language?: string;
  prefix: string;
  suffix?: string;
  /** 1 to 20; the harness defaults to 8. */
  max_lines?: number;
  /** Up to three snippets (1 500 chars each) from other open files. */
  snippets?: { path: string; text: string }[];
};

/** The 200 body of `POST .../complete`. A 204 (nothing to suggest, or a file that is never sent) is `null`. */
export type CompletionResult = { text: string; model: string; ms: number };

/** A directory in the folder picker. `git` is read from `.git/HEAD` (no git process): the branch, or a short commit id when detached. */
export type FolderEntry = { name: string; path: string; git: { branch: string } | null };

/**
 * `POST /v1/fs/pick-folder`: `path` is the folder the user chose (absolute, an existing directory); `cancelled` the
 * user closed the dialog; `error: "unavailable"` there is no chooser here (headless, tool missing), `"failed"` it
 * crashed or timed out, `"invalid"` it returned something that is not a folder. `message` explains an error.
 */
export type PickFolderResult = {
  path?: string;
  cancelled?: boolean;
  error?: "unavailable" | "failed" | "invalid";
  message?: string;
};

/** `GET /v1/fs/dirs`: child directories (never files) of `base` that match the typed prefix, at most 50. */
export type DirListing = {
  /** The directory that was listed (absolute). */
  base: string;
  entries: FolderEntry[];
  /** Present, with empty `entries`, when the base is missing or cannot be read. */
  error?: "not_found" | "not_readable";
};

/** `POST /v1/projects/{pid}/browser/proxy`: loopback proxy session for the Browser tab and Design Mode inspector. */
export type BrowserProxySession = {
  frame_url: string;
  proxy_origin: string;
  target_url: string;
  nonce: string;
};

/** Options for `POST /v1/projects/{pid}/terminals`. */
export type TerminalOpenOptions = {
  folder?: string;
  cols?: number;
  rows?: number;
  workspaceId?: string;
};

/** Exit payload of an interactive PTY session (`event: exit`). */
export type TerminalExit = {
  code: number;
  reason?: string;
};

/** Live interactive PTY session (`POST /v1/projects/{pid}/terminals` + SSE `/events`). */
export type TerminalSession = {
  sessionId: string;
  folder: string;
  cwd: string;
  shell: string;
  pid: number;
  workspace_id?: string;
  write(data: string): Promise<void>;
  resize(cols: number, rows: number): Promise<void>;
  onOutput(cb: (data: Uint8Array) => void): () => void;
  onExit(cb: (info: TerminalExit) => void): () => void;
  close(): Promise<void>;
};

/** `POST /v1/providers/{id}/login` body. */
export type AgentLoginOptions = { method?: string; cols?: number; rows?: number };

/** State a login's recheck settled on (`event: login`). */
export type AgentLoginState = "ok" | "not_logged_in" | "unchecked";

/** Structured device or browser prompt (`event: prompt`) parsed from login output. */
export type AgentLoginPrompt = {
  kind?: string;
  url?: string;
  user_code?: string;
};

/** A live login terminal (`POST /v1/providers/{id}/login` + SSE `/events`); `command` is the text to run by hand instead. */
export type AgentLoginSession = Omit<TerminalSession, "folder" | "cwd" | "shell"> & {
  command: string;
  onLogin(cb: (state: AgentLoginState) => void): () => void;
  onPrompt(cb: (prompt: AgentLoginPrompt) => void): () => void;
};

/** An agent id split at its first `@`: `claude-code@work` is base `claude-code`, account `work`. */
export function splitAgentId(id: string): { base: string; account: string } {
  const i = id.indexOf("@");
  return i < 0 ? { base: id, account: "" } : { base: id.slice(0, i), account: id.slice(i + 1) };
}

/** The inverse of {@link splitAgentId}: an empty account is the default one (the bare base id). */
export function agentIdOf(base: string, account: string): string {
  return account === "" ? base : `${base}@${account}`;
}
