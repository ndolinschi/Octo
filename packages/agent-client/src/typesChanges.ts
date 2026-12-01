import type { FileStat, ProjectMode } from "./types";

// Changes per turn, diffs and the message queue (v7). Re-exported from types.ts.

// --- v7: changes per turn and diffs ---------------------------------------------------------------------------

export type ChangeKind = "created" | "modified" | "deleted";
/** Why a change has no diff: binary, too_large, no_preimage (the content before was not kept) or pruned (older than 30 days). */
export type ChangeNote = "binary" | "too_large" | "no_preimage" | "pruned" | "";
export type ChangeSource = "write_file" | "acp_fs" | "bash" | "acp_turn";

export type FileChange = {
  id: number;
  /** Id of the orchestrator's user message that started the turn. */
  turn_id: number;
  agent_id: string;
  folder: string;
  path: string;
  kind: ChangeKind;
  /** Line counts; null when no diff is available. */
  added: number | null;
  removed: number | null;
  created_at: string;
  note: ChangeNote;
  source: ChangeSource;
};

/** One file's net change in a turn: first before to last after. A file created and deleted again is not listed. */
export type FileChangeSummary = Omit<FileChange, "id" | "agent_id"> & { change_ids: number[]; agent_ids: string[] };
export type TurnChanges = { turn_id: number; session_id?: string; files: FileChangeSummary[]; added: number; removed: number };
export type ChangeDetail = FileChange & { before: string | null; after: string | null; diff_available: boolean };
/** The file after a revert; `deleted` is set when the revert removed a file the change had created. */
export type RevertResult = FileStat & { deleted?: boolean };

// --- v7: message queue ----------------------------------------------------------------------------------------

export type QueuedMessage = {
  id: string;
  text: string;
  created_at: string;
  /** Parity B3: the mode chosen for this message. */
  mode?: ProjectMode;
  /** Parity B12: ids of the attached images. */
  attachments?: string[];
  /** Parallel sessions: the main session it waits in, and what for (its turn, or a free slot under the running caps). */
  session_id?: string;
  waiting_for?: "turn" | "slot";
};
