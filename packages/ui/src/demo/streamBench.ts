import type { Message } from "@octo/agent-client";
import { streamBenchPayload } from "../lib/streamBenchPayload";
import { emit, orchestratorOf, type ProjectRecord } from "./store";

export const STREAM_BENCH_PROJECT = "Stream throughput bench";

function assertPosInt(name: string, value: number): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`stream bench ${name} must be a positive integer (got ${value})`);
  }
  return value;
}

function nextChunk(text: string, offset: number, index: number): { piece: string; next: number } {
  const size = 3 + ((index * 7) % 6);
  if (offset >= text.length) return { piece: text.slice(0, Math.min(size, text.length)), next: Math.min(size, text.length) };
  const piece = text.slice(offset, Math.min(text.length, offset + size));
  return { piece, next: offset + piece.length };
}

export type StreamBenchFloodOpts = {
  /** Target number of `message.delta` events (default 800). */
  chunks?: number;
  /** Approximate deltas per second while flooding (default 150); `0` = as fast as `setTimeout(0)` allows. */
  chunkRate?: number;
  /** Synthetic token count for the payload (default 1000). */
  tokens?: number;
  /** Call `message.created` when done so streaming UI settles (default true). */
  finalize?: boolean;
};

declare global {
  interface Window {
    __octoStreamBench?: {
      projectId: string;
      projectName: string;
      flood(opts?: StreamBenchFloodOpts): Promise<{ chunks: number; chars: number }>;
      reset(): void;
    };
  }
}

export function installStreamBenchApi(records: Map<string, ProjectRecord>, projectId: string): void {
  if (typeof window === "undefined") return;
  let pendingTimer: ReturnType<typeof setTimeout> | null = null;
  const clearPending = () => {
    if (pendingTimer !== null) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
    }
  };
  const rec = () => {
    const r = records.get(projectId);
    if (!r) throw new Error("stream bench project missing");
    return r;
  };
  window.__octoStreamBench = {
    projectId,
    projectName: STREAM_BENCH_PROJECT,
    reset() {
      clearPending();
      const r = rec();
      const orch = orchestratorOf(r);
      r.streaming.delete(orch.id);
    },
    flood(opts = {}) {
      clearPending();
      const chunks = assertPosInt("chunks", opts.chunks ?? 800);
      const rate = opts.chunkRate ?? 150;
      if (!Number.isFinite(rate) || !Number.isInteger(rate) || rate < 0) {
        throw new RangeError(`stream bench chunkRate must be a non-negative integer (got ${opts.chunkRate})`);
      }
      const tokens = assertPosInt("tokens", opts.tokens ?? 1000);
      const finalize = opts.finalize !== false;
      const payload = streamBenchPayload(tokens);
      const r = rec();
      const orch = orchestratorOf(r);
      r.streaming.set(orch.id, "");
      let sent = 0;
      let chars = 0;
      let offset = 0;
      return new Promise((resolve) => {
        const tick = () => {
          pendingTimer = null;
          if (sent >= chunks) {
            if (finalize) {
              const text = r.streaming.get(orch.id) ?? "";
              r.streaming.delete(orch.id);
              const message: Message = {
                id: r.nextMessageId++,
                agent_id: orch.id,
                role: "assistant",
                content: [{ type: "text", text }],
                created_at: new Date().toISOString(),
              };
              r.messages.push(message);
              emit(r, { type: "message.created", message });
            }
            resolve({ chunks: sent, chars });
            return;
          }
          if (offset >= payload.length) offset = 0;
          const { piece, next } = nextChunk(payload, offset, sent);
          offset = next;
          if (piece.length === 0) {
            resolve({ chunks: sent, chars });
            return;
          }
          chars += piece.length;
          r.streaming.set(orch.id, (r.streaming.get(orch.id) ?? "") + piece);
          emit(r, { type: "message.delta", agent_id: orch.id, text: piece });
          sent += 1;
          const delay = rate <= 0 ? 0 : Math.max(0, 1000 / rate);
          pendingTimer = setTimeout(tick, delay);
        };
        tick();
      });
    },
  };
}

/** A single running turn with one user message, ready for synthetic `message.delta` floods. */
export function addStreamBenchProject(
  make: (input: { name: string; folders: { path: string; label: string }[] }, createdAt: number) => ProjectRecord,
): ProjectRecord {
  const rec = make({ name: STREAM_BENCH_PROJECT, folders: [{ path: "/Users/maya/code/stream-bench", label: "stream-bench" }] }, Date.now() - 60_000);
  const orch = orchestratorOf(rec);
  const at = new Date().toISOString();
  Object.assign(orch, { status: "running" as const, started_at: at });
  rec.project.status = "running";
  rec.project.updated_at = at;
  rec.turn = { cancelled: false };
  rec.messages.push({
    id: rec.nextMessageId++,
    agent_id: orch.id,
    role: "user",
    content: [{ type: "text", text: "Stream markdown stress (tables and fenced code)." }],
    created_at: at,
  });
  return rec;
}
