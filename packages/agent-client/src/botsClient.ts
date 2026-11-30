/**
 * Lazy-loaded HTTP + SSE implementation of `BotsApi` (contract: apps/harness/docs/bots.md).
 * Imported dynamically by `createHttpBridge` on first use so the initial client bundle stays lean.
 */
import type {
  Bot,
  BotComputerStatus,
  BotDetail,
  BotEvent,
  BotHandoff,
  BotLibraryItem,
  BotRoutine,
  BotRoutineRun,
  BotSkill,
  BotsApi,
  BotsOverview,
  BotsSettings,
  BotThread,
  RoutineWithSecret,
  SendBotMessageResult,
} from "./bots";
import { BridgeError, type EventSourceLike, type StreamHandle, type TimersLike } from "./client";
import { watchStream } from "./streamWatch";

export const BOT_EVENT_TYPES = [
  "bot.updated",
  "bot.deleted",
  "routine.updated",
  "routine.run",
  "handoff.updated",
  "library.updated",
  "computer.status",
  "settings.updated",
] as const;

export type BotsClientContext = {
  request: (method: string, path: string, body?: unknown) => Promise<unknown>;
  unwrap: <T>(promise: Promise<unknown>, key: string) => Promise<T>;
  openStream: (path: string) => EventSourceLike;
  timers?: TimersLike | undefined;
  streamStaleMs?: number | undefined;
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function parseBotEvent(data: unknown): BotEvent | undefined {
  if (typeof data !== "string" || data === "") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || typeof parsed.type !== "string") return undefined;
  return parsed as BotEvent;
}

function toStreamError(err: unknown): Error {
  if (err instanceof Error) return err;
  return new BridgeError(0, "stream_error", typeof err === "string" && err ? err : "Bots event stream error");
}

function parseOverview(body: unknown): BotsOverview {
  if (!isRecord(body) || !Array.isArray(body.bots)) {
    throw new BridgeError(0, "invalid_response", 'missing "bots" in response');
  }
  const templates = Array.isArray(body.templates) ? (body.templates as BotsOverview["templates"]) : [];
  return { ...(body as BotsOverview), templates };
}

function parseRoutineWithSecret(body: unknown): RoutineWithSecret {
  if (!isRecord(body) || !isRecord(body.routine)) {
    throw new BridgeError(0, "invalid_response", 'missing "routine" in response');
  }
  return {
    routine: body.routine as BotRoutine,
    ...(typeof body.webhook_secret === "string" ? { webhook_secret: body.webhook_secret } : {}),
  };
}

export function createBotsApi(ctx: BotsClientContext): BotsApi {
  const { request, unwrap, openStream, timers, streamStaleMs } = ctx;
  const enc = encodeURIComponent;
  const botPath = (id: string) => `/v1/bots/${enc(id)}`;
  const routinePath = (botId: string, routineId: string) => `${botPath(botId)}/routines/${enc(routineId)}`;

  return {
    list: async () => parseOverview(await request("GET", "/v1/bots")),
    bootstrap: async () => parseOverview(await request("POST", "/v1/bots/bootstrap")),
    updateSettings: (patch) => unwrap<BotsSettings>(request("PATCH", "/v1/bots/settings", patch), "settings"),
    create: (input) => unwrap<Bot>(request("POST", "/v1/bots", input), "bot"),
    get: async (botId) => {
      const body = await request("GET", botPath(botId));
      if (!isRecord(body) || !isRecord(body.bot)) {
        throw new BridgeError(0, "invalid_response", 'missing "bot" in response');
      }
      return body as BotDetail;
    },
    update: (botId, patch) => unwrap<Bot>(request("PATCH", botPath(botId), patch), "bot"),
    delete: async (botId) => {
      await request("DELETE", botPath(botId));
    },
    getThread: async (botId) => {
      const body = await request("GET", `${botPath(botId)}/thread`);
      if (!isRecord(body) || !isRecord(body.bot)) {
        throw new BridgeError(0, "invalid_response", 'missing "bot" in response');
      }
      return body as BotThread;
    },
    sendMessage: (botId, text, opts) => {
      const payload = {
        text,
        ...(opts?.mode !== undefined ? { mode: opts.mode } : {}),
        ...(opts?.attachments !== undefined ? { attachments: opts.attachments } : {}),
      };
      return request("POST", `${botPath(botId)}/messages`, payload) as Promise<SendBotMessageResult>;
    },
    stop: (botId) => unwrap<Bot>(request("POST", `${botPath(botId)}/stop`), "bot"),
    listRoutines: (botId) => unwrap<BotRoutine[]>(request("GET", `${botPath(botId)}/routines`), "routines"),
    createRoutine: async (botId, input) => parseRoutineWithSecret(await request("POST", `${botPath(botId)}/routines`, input)),
    updateRoutine: (botId, routineId, patch) => unwrap<BotRoutine>(request("PATCH", routinePath(botId, routineId), patch), "routine"),
    deleteRoutine: async (botId, routineId) => {
      await request("DELETE", routinePath(botId, routineId));
    },
    testRoutine: (botId, routineId) => unwrap<BotRoutineRun>(request("POST", `${routinePath(botId, routineId)}/test`), "run"),
    rotateRoutineWebhook: async (botId, routineId) => parseRoutineWithSecret(await request("POST", `${routinePath(botId, routineId)}/rotate-webhook`)),
    listRoutineRuns: (botId, routineId) => unwrap<BotRoutineRun[]>(request("GET", `${routinePath(botId, routineId)}/runs`), "runs"),
    listLibrary: (botId, params) => {
      const q: string[] = [];
      if (params?.kind !== undefined) q.push(`kind=${enc(params.kind)}`);
      if (params?.pinned !== undefined) q.push(`pinned=${params.pinned ? "true" : "false"}`);
      if (params?.q !== undefined && params.q !== "") q.push(`q=${enc(params.q)}`);
      const suffix = q.length > 0 ? `?${q.join("&")}` : "";
      return unwrap<BotLibraryItem[]>(request("GET", `${botPath(botId)}/library${suffix}`), "items");
    },
    createLibraryItem: (botId, input) => unwrap<BotLibraryItem>(request("POST", `${botPath(botId)}/library`, input), "item"),
    updateLibraryItem: (botId, itemId, patch) => unwrap<BotLibraryItem>(request("PATCH", `${botPath(botId)}/library/${enc(itemId)}`, patch), "item"),
    deleteLibraryItem: async (botId, itemId) => {
      await request("DELETE", `${botPath(botId)}/library/${enc(itemId)}`);
    },
    listHandoffs: (botId) => unwrap<BotHandoff[]>(request("GET", `${botPath(botId)}/handoffs`), "handoffs"),
    listSkills: () => unwrap<BotSkill[]>(request("GET", "/v1/bot-skills"), "skills"),
    createSkill: (input) => unwrap<BotSkill>(request("POST", "/v1/bot-skills", input), "skill"),
    updateSkill: (skillId, patch) => unwrap<BotSkill>(request("PATCH", `/v1/bot-skills/${enc(skillId)}`, patch), "skill"),
    deleteSkill: async (skillId) => {
      await request("DELETE", `/v1/bot-skills/${enc(skillId)}`);
    },
    getComputer: () => unwrap<BotComputerStatus>(request("GET", "/v1/bots/computer"), "computer"),
    wakeComputer: () => unwrap<BotComputerStatus>(request("POST", "/v1/bots/computer/wake"), "computer"),
    resetComputerTemp: () => unwrap<BotComputerStatus>(request("POST", "/v1/bots/computer/reset-temp"), "computer"),
    subscribe(onEvent, onError) {
      let lastSeq = 0;
      const forwardError = onError ? (err: unknown) => onError(toStreamError(err)) : undefined;
      const h: StreamHandle = {
        seen: 0,
        source: null,
        open: () => {
          const s = openStream("/v1/bots/events");
          const alive = () => (h.seen = timers?.now() ?? Date.now());
          h.source = s;
          alive();
          s.onopen = () => {
            lastSeq = 0;
            alive();
          };
          s.onerror = (err) => {
            forwardError?.(err);
            if (s.readyState === 2 && h.source === s) h.refused?.();
          };
          s.addEventListener("heartbeat", alive);
          for (const type of BOT_EVENT_TYPES) {
            s.addEventListener(type, (ev) => {
              alive();
              const event = parseBotEvent(ev.data);
              if (!event) return;
              if (event.seq > 0) {
                if (event.seq === 1 && lastSeq > 1) lastSeq = 1;
                else if (event.seq <= lastSeq) return;
                else lastSeq = event.seq;
              }
              onEvent(event);
            });
          }
        },
      };
      h.open();
      const stop = watchStream(h, forwardError, timers, streamStaleMs);
      return () => {
        stop();
        const s = h.source;
        h.source = null;
        if (s) {
          s.onopen = null;
          s.onerror = null;
          s.close();
        }
      };
    },
  };
}
