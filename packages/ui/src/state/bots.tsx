import {
  applyBotEvent,
  EMPTY_BOTS_STATE,
  type Bot,
  type BotComputerStatus,
  type BotDetail,
  type BotHandoff,
  type BotLibraryItem,
  type BotLibraryKind,
  type BotRoutine,
  type BotRoutineRun,
  type BotSkill,
  type BotsSettings,
  type BotsState,
  type CreateBotInput,
  type CreateLibraryItemInput,
  type CreateRoutineInput,
  type CreateSkillInput,
  type RoutineWithSecret,
  type UpdateBotInput,
  type UpdateRoutineInput,
  type UpdateSkillInput,
} from "@octo/agent-client";
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { errorMessage } from "../lib/format";
import { useApp } from "./app";
import { syncBotTabStates } from "./botTabs";

export type BotsContextValue = {
  available: boolean;
  loading: boolean;
  error: string | null;
  state: BotsState;
  skills: BotSkill[];
  refresh(): Promise<void>;
  refreshSkills(): Promise<void>;
  bootstrap(): Promise<void>;
  updateSettings(patch: Partial<BotsSettings>): Promise<BotsSettings>;
  createBot(input: CreateBotInput): Promise<Bot>;
  updateBot(botId: string, patch: UpdateBotInput): Promise<Bot>;
  deleteBot(botId: string): Promise<void>;
  stopBot(botId: string): Promise<Bot>;
  loadBotDetail(botId: string): Promise<BotDetail | null>;
  createRoutine(botId: string, input: CreateRoutineInput): Promise<RoutineWithSecret>;
  updateRoutine(botId: string, routineId: string, patch: UpdateRoutineInput): Promise<BotRoutine>;
  deleteRoutine(botId: string, routineId: string): Promise<void>;
  testRoutine(botId: string, routineId: string): Promise<BotRoutineRun>;
  rotateRoutineWebhook(botId: string, routineId: string): Promise<RoutineWithSecret>;
  loadRoutineRuns(botId: string, routineId: string): Promise<BotRoutineRun[]>;
  loadLibrary(botId: string, params?: { kind?: BotLibraryKind; pinned?: boolean; q?: string }): Promise<BotLibraryItem[]>;
  createLibraryItem(botId: string, input: CreateLibraryItemInput): Promise<BotLibraryItem>;
  updateLibraryItem(botId: string, itemId: string, patch: { pinned?: boolean; title?: string }): Promise<BotLibraryItem>;
  deleteLibraryItem(botId: string, itemId: string): Promise<void>;
  loadHandoffs(botId: string): Promise<BotHandoff[]>;
  createSkill(input: CreateSkillInput): Promise<BotSkill>;
  updateSkill(skillId: string, patch: UpdateSkillInput): Promise<BotSkill>;
  deleteSkill(skillId: string): Promise<void>;
  wakeComputer(): Promise<BotComputerStatus | null>;
  resetComputerTemp(): Promise<BotComputerStatus | null>;
};

const BotsContext = createContext<BotsContextValue | null>(null);

let sharedBots: BotsContextValue | null = null;
const sharedSubs = new Set<() => void>();

function publishSharedBots(next: BotsContextValue | null): void {
  if (sharedBots === next) return;
  sharedBots = next;
  sharedSubs.forEach((fn) => fn());
}

function subscribeSharedBots(cb: () => void): () => void {
  sharedSubs.add(cb);
  return () => {
    sharedSubs.delete(cb);
  };
}

function getSharedBots(): BotsContextValue | null {
  return sharedBots;
}

export function BotsProvider(props: { children: ReactNode }) {
  const { bridge, health } = useApp();
  const api = bridge.bots;
  const available = api !== undefined;
  const [state, setState] = useState<BotsState>(EMPTY_BOTS_STATE);
  const [skills, setSkills] = useState<BotSkill[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const loadedOnce = useRef(false);

  const refresh = useCallback(async () => {
    if (!api) return;
    if (!loadedOnce.current) setLoading(true);
    setError(null);
    try {
      const overview = await api.list();
      loadedOnce.current = true;
      setState((prev) => ({
        ...prev,
        bots: overview.bots,
        settings: overview.settings,
        computer: overview.computer,
        templates: overview.templates,
        hostProjectId: overview.host_project_id,
      }));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  }, [api]);

  const refreshSkills = useCallback(async () => {
    if (!api) return;
    try {
      const next = await api.listSkills();
      setSkills(next);
    } catch {
      // Soft-fail skill refresh; settings surface handles explicit errors.
    }
  }, [api]);

  useEffect(() => {
    if (!api || health !== "online") return;
    void refresh();
    void refreshSkills();
    const unsub = api.subscribe(
      (ev) => setState((prev) => applyBotEvent(prev, ev)),
      () => undefined,
    );
    return unsub;
  }, [api, health, refresh, refreshSkills]);

  const requireApi = useCallback(() => {
    if (!api) throw new Error("Bots API is not available on this bridge.");
    return api;
  }, [api]);

  const value = useMemo<BotsContextValue>(
    () => ({
      available,
      loading,
      error,
      state,
      skills,
      refresh,
      refreshSkills,
      bootstrap: async () => {
        const overview = await requireApi().bootstrap();
        loadedOnce.current = true;
        setState((prev) => ({
          ...prev,
          bots: overview.bots,
          settings: overview.settings,
          computer: overview.computer,
          templates: overview.templates,
          hostProjectId: overview.host_project_id,
        }));
      },
      updateSettings: async (patch) => {
        const settings = await requireApi().updateSettings(patch);
        setState((prev) => ({ ...prev, settings }));
        return settings;
      },
      createBot: async (input) => {
        const bot = await requireApi().create(input);
        setState((prev) => applyBotEvent(prev, { type: "bot.updated", seq: 0, bot }));
        return bot;
      },
      updateBot: async (botId, patch) => {
        const bot = await requireApi().update(botId, patch);
        setState((prev) => applyBotEvent(prev, { type: "bot.updated", seq: 0, bot }));
        return bot;
      },
      deleteBot: async (botId) => {
        await requireApi().delete(botId);
        setState((prev) => applyBotEvent(prev, { type: "bot.deleted", seq: 0, bot_id: botId }));
      },
      stopBot: async (botId) => {
        const bot = await requireApi().stop(botId);
        setState((prev) => applyBotEvent(prev, { type: "bot.updated", seq: 0, bot }));
        return bot;
      },
      loadBotDetail: async (botId) => {
        if (!api) return null;
        const detail = await api.get(botId);
        setState((prev) => ({
          ...applyBotEvent(prev, { type: "bot.updated", seq: 0, bot: detail.bot }),
          routinesByBot: { ...prev.routinesByBot, [botId]: detail.routines },
          handoffsByBot: { ...prev.handoffsByBot, [botId]: detail.handoffs },
          libraryByBot: { ...prev.libraryByBot, [botId]: detail.library_recent },
        }));
        return detail;
      },
      createRoutine: async (botId, input) => {
        const res = await requireApi().createRoutine(botId, input);
        setState((prev) => applyBotEvent(prev, { type: "routine.updated", seq: 0, routine: res.routine }));
        return res;
      },
      updateRoutine: async (botId, routineId, patch) => {
        const routine = await requireApi().updateRoutine(botId, routineId, patch);
        setState((prev) => applyBotEvent(prev, { type: "routine.updated", seq: 0, routine }));
        return routine;
      },
      deleteRoutine: async (botId, routineId) => {
        await requireApi().deleteRoutine(botId, routineId);
        setState((prev) => applyBotEvent(prev, { type: "routine.updated", seq: 0, bot_id: botId, routine_id: routineId, deleted: true }));
      },
      testRoutine: async (botId, routineId) => {
        const run = await requireApi().testRoutine(botId, routineId);
        setState((prev) => applyBotEvent(prev, { type: "routine.run", seq: 0, run }));
        return run;
      },
      rotateRoutineWebhook: async (botId, routineId) => {
        const res = await requireApi().rotateRoutineWebhook(botId, routineId);
        setState((prev) => applyBotEvent(prev, { type: "routine.updated", seq: 0, routine: res.routine }));
        return res;
      },
      loadRoutineRuns: async (botId, routineId) => {
        const runs = await requireApi().listRoutineRuns(botId, routineId);
        setState((prev) => ({ ...prev, runsByRoutine: { ...prev.runsByRoutine, [routineId]: runs } }));
        return runs;
      },
      loadLibrary: async (botId, params) => {
        const items = await requireApi().listLibrary(botId, params);
        if (!params || (!params.kind && !params.pinned && !params.q)) {
          setState((prev) => ({ ...prev, libraryByBot: { ...prev.libraryByBot, [botId]: items } }));
        }
        return items;
      },
      createLibraryItem: async (botId, input) => {
        const item = await requireApi().createLibraryItem(botId, input);
        setState((prev) => applyBotEvent(prev, { type: "library.updated", seq: 0, item }));
        return item;
      },
      updateLibraryItem: async (botId, itemId, patch) => {
        const item = await requireApi().updateLibraryItem(botId, itemId, patch);
        setState((prev) => applyBotEvent(prev, { type: "library.updated", seq: 0, item }));
        return item;
      },
      deleteLibraryItem: async (botId, itemId) => {
        await requireApi().deleteLibraryItem(botId, itemId);
        setState((prev) => applyBotEvent(prev, { type: "library.updated", seq: 0, bot_id: botId, item_id: itemId, deleted: true }));
      },
      loadHandoffs: async (botId) => {
        const handoffs = await requireApi().listHandoffs(botId);
        setState((prev) => ({ ...prev, handoffsByBot: { ...prev.handoffsByBot, [botId]: handoffs } }));
        return handoffs;
      },
      createSkill: async (input) => {
        const skill = await requireApi().createSkill(input);
        setSkills((prev) => [skill, ...prev.filter((s) => s.id !== skill.id)]);
        return skill;
      },
      updateSkill: async (skillId, patch) => {
        const skill = await requireApi().updateSkill(skillId, patch);
        setSkills((prev) => prev.map((s) => (s.id === skill.id ? skill : s)));
        return skill;
      },
      deleteSkill: async (skillId) => {
        await requireApi().deleteSkill(skillId);
        setSkills((prev) => prev.filter((s) => s.id !== skillId));
      },
      wakeComputer: async () => {
        if (!api) return null;
        const computer = await api.wakeComputer();
        setState((prev) => ({ ...prev, computer }));
        return computer;
      },
      resetComputerTemp: async () => {
        if (!api) return null;
        const computer = await api.resetComputerTemp();
        setState((prev) => ({ ...prev, computer }));
        return computer;
      },
    }),
    [api, available, error, loading, refresh, refreshSkills, requireApi, skills, state],
  );

  useEffect(() => {
    syncBotTabStates(state.bots);
  }, [state.bots]);

  useLayoutEffect(() => {
    publishSharedBots(value);
  }, [value]);

  useEffect(
    () => () => {
      publishSharedBots(null);
    },
    [],
  );

  return <BotsContext.Provider value={value}>{props.children}</BotsContext.Provider>;
}

/** Returns the Bots context when mounted inside `BotsProvider` (or via the lazy host store), or null otherwise. */
export function useOptionalBots(): BotsContextValue | null {
  const ctx = useContext(BotsContext);
  const shared = useSyncExternalStore(subscribeSharedBots, getSharedBots);
  return ctx ?? shared;
}

/** Returns the Bots context (throws if used outside `BotsProvider`). */
export function useBots(): BotsContextValue {
  const ctx = useOptionalBots();
  if (!ctx) throw new Error("useBots must be used within BotsProvider");
  return ctx;
}
