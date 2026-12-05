import type { ContentBlock, Message } from "@octo/agent-client";
import { promptSource } from "./promptSource";
import { harnessTool, SPAWN_TOOL } from "./toolName";

export type ToolUse = Extract<ContentBlock, { type: "tool_use" }>;

export type TranscriptItem =
  { kind: "text"; key: string; text: string } | { kind: "tools"; key: string; uses: ToolUse[] } | { kind: "delegations"; key: string; uses: ToolUse[] };

export type Turn = {
  key: string;
  prompt: Message | null;
  items: TranscriptItem[];
  /** created_at of the last message in the turn (assistant or tool result). */
  lastAt: string | null;
};

function userText(message: Message): string | null {
  const content = message.content;
  const n = content.length;
  if (n === 0) return null;
  if (n === 1) {
    const b = content[0];
    return b?.type === "text" ? b.text : null;
  }
  let first: string | null = null;
  let parts: string[] | null = null;
  for (let i = 0; i < n; i++) {
    const b = content[i];
    if (b?.type !== "text") continue;
    if (first === null) first = b.text;
    else {
      parts ??= [first];
      parts.push(b.text);
    }
  }
  return parts !== null ? parts.join("\n\n") : first;
}

export function promptText(message: Message): string {
  return userText(message) ?? "";
}

/**
 * True for a prompt the person sent (excludes `tool_result` rows, which are also stored with
 * `role: "user"`, and automated harness prompts such as sub-agent reports, routines, handoffs, and Autopilot).
 */
export function isUserPrompt(message: Message): boolean {
  if (message.role !== "user") return false;
  if (message.command === "report" || promptSource(message.command) !== null) return false;
  for (const b of message.content) {
    if (b.type === "text" || b.type === "image") return true;
  }
  return false;
}

const turnsCache = new WeakMap<readonly Message[], Turn[]>();

export function buildTurns(messages: readonly Message[]): Turn[] {
  const cached = turnsCache.get(messages);
  if (cached) return cached;

  const turns: Turn[] = [];
  let current: Turn | null = null;
  let lastDelegationMsgId: number | null = null;

  for (const message of messages) {
    if (message.role === "user") {
      if (userText(message) === null) {
        if (current) current.lastAt = message.created_at;
        continue;
      }
      current = { key: `t${message.id}`, prompt: message, items: [], lastAt: null };
      turns.push(current);
      continue;
    }
    if (!current) {
      current = { key: `t0-${message.id}`, prompt: null, items: [], lastAt: null };
      turns.push(current);
    }
    current.lastAt = message.created_at;
    const items = current.items;
    const content = message.content;
    for (let i = 0; i < content.length; i++) {
      const block = content[i];
      if (!block) continue;
      if (block.type === "text") {
        if (block.text.trim()) items.push({ kind: "text", key: `${message.id}.${i}`, text: block.text });
        continue;
      }
      if (block.type !== "tool_use") continue;
      // An MCP-prefixed harness tool (an ACP orchestrator's `mcp__octo-harness__spawn_agent`) is the built-in one.
      const name = harnessTool(block.name);
      const use = name === block.name ? block : { ...block, name };
      const kind = name === SPAWN_TOOL ? "delegations" : "tools";
      const last = items[items.length - 1];
      const sameMessageGroup = last?.kind === "delegations" && lastDelegationMsgId === message.id;
      if (last?.kind === kind && (kind === "tools" || sameMessageGroup)) {
        last.uses.push(use);
      } else {
        items.push({ kind, key: `${message.id}.${i}`, uses: [use] });
        if (kind === "delegations") lastDelegationMsgId = message.id;
      }
    }
  }
  turnsCache.set(messages, turns);
  return turns;
}

/** How a finished turn ended; null while it runs or when nothing says (an earlier turn after a reload). */
export type TurnEnd = "completed" | "failed" | "cancelled" | null;

export type RequestState = "done" | "working" | "failed" | "stopped";

/** One user request of a conversation, for the turn rail and the floating composer's status chip. */
export type RequestSummary = { id: number; text: string; state: RequestState; startedAt: number; endedAt: number | null };

/**
 * The requests of a conversation with their state: the last one is working while the agent runs, failed
 * or stopped when the last turn ended so; earlier ones are done, lasting from the prompt to their last message.
 */
export function requestSummaries(turns: readonly Turn[], running: boolean, lastTurn: "completed" | "failed" | "cancelled" | null): RequestSummary[] {
  const out: RequestSummary[] = [];
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i];
    if (!t?.prompt) continue;
    const last = i === turns.length - 1;
    const state: RequestState = last && running ? "working" : last && lastTurn === "failed" ? "failed" : last && lastTurn === "cancelled" ? "stopped" : "done";
    out.push({
      id: t.prompt.id,
      text: promptText(t.prompt),
      state,
      startedAt: Date.parse(t.prompt.created_at),
      endedAt: state === "working" || !t.lastAt ? null : Date.parse(t.lastAt),
    });
  }
  return out;
}

/** Decision 57: the request rail appears from five requests (fewer are all on screen or one scroll away). */
export const RAIL_MIN_REQUESTS = 5;
export function showRail(requests: number): boolean {
  return requests >= RAIL_MIN_REQUESTS;
}
