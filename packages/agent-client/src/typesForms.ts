// Approvals, forms, secrets and dynamic forms. Re-exported from types.ts.

// --- v7: approvals --------------------------------------------------------------------------------------------

/** The wire carries "write", "command", "acp", "network" (web_fetch), and "memory" (auto-memory prompt/review). */
export type ApprovalKind = "write" | "command" | "acp" | "network" | "memory";
/**
 * `allow_for_turn`: this request, and the same kind from the same agent for the rest of the turn (commands: the same
 * program; fetches: the same host; ACP: the same tool kind). `allow_all_for_turn`: this request and every further
 * request of the turn, from any agent and of any kind. Neither outlives the turn.
 */
export type ApprovalDecision = "allow" | "allow_for_turn" | "allow_all_for_turn" | "allow_always" | "deny";
/** A rule an `allow_always` answer saves: `match` is a command prefix (the whole command when `exact`), a path glob or a host glob. */
export type ApprovalRuleSpec = { tool: string; match: string; exact: boolean };
/** A saved "always allow" rule of a project. */
export type ApprovalRule = ApprovalRuleSpec & { id: string; created_at: string };
export type ApprovalOption = { id: string; label: string; kind: "allow_once" | "allow_always" | "reject_once" | "reject_always" };
export type Approval = {
  id: string;
  agent_id: string;
  /** Parallel sessions: the main session whose turn asks. */
  session_id?: string;
  /** The agent's role, or the plugin id of an ACP agent. */
  agent_label: string;
  turn_id: number;
  kind: ApprovalKind;
  /** "Write src/a.ts", the command line, or the ACP tool title. */
  title: string;
  detail: {
    folder?: string;
    path?: string;
    diff?: { added: number; removed: number };
    command?: string;
    /** The options an ACP agent offered (kind `acp`). */
    options?: ApprovalOption[];
    /** The change as a unified diff (write_file and edit; cut at 20 kB). */
    patch?: string;
    /** What a web_fetch would fetch (kind `network`). */
    url?: string;
    /** What a memory write would save or modify (kind `memory`). */
    memory_command?: string;
    memory_kind?: string;
    memory_text?: string;
    memory_about?: string;
    memory_path?: string;
  };
  created_at: string;
  /** The tool behind the request: bash, write_file, edit, web_fetch or `acp:<kind>`. */
  tool?: string;
  /** The rule `allow_always` saves by default; absent when no rule can be saved (a compound shell command, ...). */
  suggested_rule?: ApprovalRuleSpec;
  /** `allow_for_turn` would remember nothing (a compound shell command): do not offer it; sent anyway, it allows once. */
  no_turn_grant?: boolean;
};
/** `match` (with `allow_always`) overrides the suggested rule; it must cover the request (400 `invalid_request` otherwise; 422 `no_rule` when none can be saved). */
export type ApprovalAnswer = { decision: ApprovalDecision; option_id?: string; note?: string; match?: string };
/** A rule was saved by an `allow_always` answer / deleted. */
export type ApprovalRuleCreatedEvent = { type: "approval_rule.created"; seq: number; rule: ApprovalRule };
export type ApprovalRuleDeletedEvent = { type: "approval_rule.deleted"; seq: number; id: string };

// --- v7: forms and secrets (decision 43) ----------------------------------------------------------------------

export type InputFieldKind = "secret" | "text" | "select" | "confirm" | "path";
export type InputField = {
  id: string;
  label: string;
  kind: InputFieldKind;
  options?: string[];
  required?: boolean;
  help?: string;
};
export type InputRequest = {
  id: string;
  agent_id: string;
  /** Parallel sessions: the main session whose turn asks. */
  session_id?: string;
  agent_label: string;
  turn_id: number;
  title: string;
  reason: string;
  /** The legacy field list; the harness keeps it for old clients (dynamic forms §A, decision 2). */
  fields: InputField[];
  /**
   * The form itself (dynamic forms §A.1): the MCP elicitation schema plus `x-octo` keys. Every harness that knows schema
   * forms sends it (also for a `fields` form, converted); absent from an older harness, in which case the UI converts
   * `fields` itself.
   */
  schema?: FormSchema;
  /** Who opened the form; absent means the agent's `request_input` tool. */
  source?: FormSource;
  created_at: string;
};
/** Submit with `values` by property id (strings, numbers, booleans, arrays of strings), or skip. */
export type InputAnswer = { skip?: boolean; values?: Record<string, FormValue> };

// --- dynamic forms (spec 2026-11-15, §A.1): one schema for every form ------------------------------------------

/** A scalar a condition compares with. */
export type FormScalar = string | number | boolean;
/** A property is shown only while `field` (an earlier property) equals `equals`, or any value of the list. */
export type FormCondition = { field: string; equals: FormScalar | FormScalar[] };
export type FormChoice = { const: string; title: string };
/** Octo's keys of one property (ignored by a plain MCP / JSON Schema reader). */
export type FormPropertyOcto = {
  placeholder?: string;
  visible_when?: FormCondition;
  multiline?: boolean;
  step?: number;
  widget?: "path";
  path_kind?: "file" | "folder";
  /** A boolean that must be ticked (a legacy required `confirm` field). */
  accept?: boolean;
};
type FormPropertyBase = { title?: string; description?: string; "x-octo"?: FormPropertyOcto };
export type FormStringFormat = "email" | "uri" | "date" | "date-time" | "password";
export type FormProperty = FormPropertyBase &
  (
    | {
        type: "string";
        format?: FormStringFormat;
        minLength?: number;
        maxLength?: number;
        pattern?: string;
        default?: string;
        enum?: undefined;
        oneOf?: undefined;
      }
    | { type: "string"; enum: string[]; enumNames?: string[]; default?: string; format?: undefined; oneOf?: undefined }
    | { type: "string"; oneOf: FormChoice[]; default?: string; format?: undefined; enum?: undefined }
    | { type: "number" | "integer"; minimum?: number; maximum?: number; default?: number }
    | { type: "boolean"; default?: boolean }
    | {
        type: "array";
        items: { type: "string"; enum: string[]; enumNames?: string[] } | { anyOf: FormChoice[] };
        minItems?: number;
        maxItems?: number;
        default?: string[];
      }
  );
export type FormSchema = {
  type: "object";
  properties: Record<string, FormProperty>;
  required?: string[];
  /** Normalised by the service: `order` always lists every property. */
  "x-octo"?: { order?: string[]; groups?: { title: string; fields: string[] }[]; submit_label?: string };
};
/** One answered value: numbers stay numbers, many-of choices are arrays. */
export type FormValue = string | number | boolean | string[];
export type FormSource = { kind: "tool" } | { kind: "tool_server"; server: string; tool: string };
/** A stored secret: its name only. Agents use it as `secret:<name>`. */
export type SecretInfo = { name: string; updated_at: string };
