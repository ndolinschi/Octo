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
import type { GlyphState } from "../lib/stateGlyph";
import { useAppActions, useAppState } from "./app";
import { registerBotUpdater, replaceBotTabStates, type BotTabEntry } from "./botTabs";

/** Shared state glyph mapping for Bots across Sidebar, TabPicker, TabStrip, and Settings (`needs > working`). */
export function botGlyphState(bot: { state: Bot["state"]; needs_you?: boolean; enabled?: boolean }): GlyphState {
  if (bot.state === "waiting" || bot.needs_you) return "needs";
  if (bot.state === "working") return "working";
  if (bot.state === "failed" || bot.state === "queued") return bot.state;
  return bot.state === "stopped" || bot.enabled === false ? "stopped" : "idle";
}

/** Shared deterministic ordering for Bots across Sidebar and TabPicker: pinned first, then most recently active, then name. */
export function sortBots(list: readonly Bot[]): Bot[] {
  if (list.length <= 1) return [...list];
  const decorated = list.map((bot) => ({ bot, ts: bot.last_activity_at ? Date.parse(bot.last_activity_at) : 0 }));
  decorated.sort((a, b) => {
    if (a.bot.pinned !== b.bot.pinned) return a.bot.pinned ? -1 : 1;
    if (a.ts !== b.ts) return b.ts - a.ts;
    return a.bot.name.localeCompare(b.bot.name);
  });
  return decorated.map((d) => d.bot);
}

export type BotsContextValue = {
  available: boolean;
  loading: boolean;
  error: string | null;
  state: BotsState;
  skills: BotSkill[];
  loadedRoutines: ReadonlySet<string>;
  loadedLibrary: ReadonlySet<string>;
  refresh(): Promise<void>;
  refreshSkills(): Promise<void>;
  bootstrap(): Promise<void>;
  updateSettings(patch: Partial<BotsSettings>): Promise<BotsSettings>;
  createBot(input: CreateBotInput): Promise<Bot>;
  updateBot(botId: string, patch: UpdateBotInput): Promise<Bot>;
  deleteBot(botId: string): Promise<void>;
  stopBot(botId: string): Promise<Bot>;
  loadBotDetail(botId: string): Promise<BotDetail | null>;
  loadRoutines(botId: string): Promise<BotRoutine[]>;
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
  const { bridge } = useAppActions();
  const { health } = useAppState();
  const api = bridge.bots;
  const available = api !== undefined;
  const [state, setState] = useState<BotsState>(EMPTY_BOTS_STATE);
  const [skills, setSkills] = useState<BotSkill[]>([]);
  const [loadedRoutines, setLoadedRoutines] = useState<ReadonlySet<string>>(() => new Set());
  const [loadedLibrary, setLoadedLibrary] = useState<ReadonlySet<string>>(() => new Set());
  const loadedLibraryRef = useRef(new Set<string>());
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
    const unsub = api.subscribe((ev) => {
      if (ev.type === "bot.deleted") {
        loadedLibraryRef.current.delete(ev.bot_id);
        setLoadedRoutines((prev) => {
          if (!prev.has(ev.bot_id)) return prev;
          const next = new Set(prev);
          next.delete(ev.bot_id);
          return next;
        });
        setLoadedLibrary((prev) => {
          if (!prev.has(ev.bot_id)) return prev;
          const next = new Set(prev);
          next.delete(ev.bot_id);
          return next;
        });
      }
      setState((prev) => applyBotEvent(prev, ev));
    });
    return unsub;
  }, [api, health, refresh]);

  const requireApi = useCallback(() => {
    if (!api) throw new Error("Bots API is not available on this bridge.");
    return api;
  }, [api]);

  const inflightDetail = useRef(new Map<string, Promise<BotDetail | null>>());
  const inflightRoutines = useRef(new Map<string, Promise<BotRoutine[]>>());
  const inflightLibrary = useRef(new Map<string, Promise<BotLibraryItem[]>>());

  type BotActions = Omit<BotsContextValue, "available" | "loading" | "error" | "state" | "skills" | "loadedRoutines" | "loadedLibrary">;

  const actions = useMemo<BotActions>(
    () => ({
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
        loadedLibraryRef.current.delete(botId);
        setLoadedRoutines((prev) => {
          if (!prev.has(botId)) return prev;
          const next = new Set(prev);
          next.delete(botId);
          return next;
        });
        setLoadedLibrary((prev) => {
          if (!prev.has(botId)) return prev;
          const next = new Set(prev);
          next.delete(botId);
          return next;
        });
        setState((prev) => applyBotEvent(prev, { type: "bot.deleted", seq: 0, bot_id: botId }));
      },
      stopBot: async (botId) => {
        const bot = await requireApi().stop(botId);
        setState((prev) => applyBotEvent(prev, { type: "bot.updated", seq: 0, bot }));
        return bot;
      },
      loadBotDetail: async (botId) => {
        if (!api) return null;
        const pending = inflightDetail.current.get(botId);
        if (pending) return pending;
        const p = api
          .get(botId)
          .then((detail) => {
            setState((prev) => ({
              ...applyBotEvent(prev, { type: "bot.updated", seq: 0, bot: detail.bot }),
              routinesByBot: { ...prev.routinesByBot, [botId]: detail.routines },
              handoffsByBot: { ...prev.handoffsByBot, [botId]: detail.handoffs },
              // Never overwrite an already-loaded full library list with the truncated recent subset.
              libraryByBot:
                loadedLibraryRef.current.has(botId) || botId in prev.libraryByBot
                  ? prev.libraryByBot
                  : { ...prev.libraryByBot, [botId]: detail.library_recent },
            }));
            return detail;
          })
          .finally(() => {
            inflightDetail.current.delete(botId);
          });
        inflightDetail.current.set(botId, p);
        return p;
      },
      loadRoutines: async (botId) => {
        const pending = inflightRoutines.current.get(botId);
        if (pending) return pending;
        const p = requireApi()
          .listRoutines(botId)
          .then((routines) => {
            setState((prev) => ({ ...prev, routinesByBot: { ...prev.routinesByBot, [botId]: routines } }));
            setLoadedRoutines((prev) => (prev.has(botId) ? prev : new Set(prev).add(botId)));
            return routines;
          })
          .finally(() => {
            inflightRoutines.current.delete(botId);
          });
        inflightRoutines.current.set(botId, p);
        return p;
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
        const unfiltered = !params || (!params.kind && !params.pinned && !params.q);
        if (unfiltered) {
          const pending = inflightLibrary.current.get(botId);
          if (pending) return pending;
        }
        const p = requireApi()
          .listLibrary(botId, params)
          .then((items) => {
            if (unfiltered) {
              loadedLibraryRef.current.add(botId);
              setState((prev) => ({ ...prev, libraryByBot: { ...prev.libraryByBot, [botId]: items } }));
              setLoadedLibrary((prev) => (prev.has(botId) ? prev : new Set(prev).add(botId)));
            }
            return items;
          })
          .finally(() => {
            if (unfiltered) inflightLibrary.current.delete(botId);
          });
        if (unfiltered) inflightLibrary.current.set(botId, p);
        return p;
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
    [api, refresh, refreshSkills, requireApi],
  );

  const value = useMemo<BotsContextValue>(
    () => ({
      available,
      loading,
      error,
      state,
      skills,
      loadedRoutines,
      loadedLibrary,
      ...actions,
    }),
    [actions, available, error, loadedLibrary, loadedRoutines, loading, skills, state],
  );

  const botsFeatureEnabled = state.settings?.enabled !== false;
  useLayoutEffect(() => {
    const next = new Map<string, BotTabEntry>();
    for (const b of state.bots) {
      next.set(b.id, {
        id: b.id,
        name: b.name,
        state: b.state,
        glyph: botGlyphState(b),
        visible: botsFeatureEnabled && b.enabled && !b.hidden,
        model: b.model,
        accessMode: b.access_mode,
        sessionId: b.session_id,
        avatarIcon: b.avatar_icon,
        avatarColor: b.avatar_color,
      });
    }
    replaceBotTabStates(next);
  }, [state.bots, botsFeatureEnabled]);

  useEffect(() => {
    registerBotUpdater(actions.updateBot);
    return () => {
      registerBotUpdater(null);
    };
  }, [actions.updateBot]);

  useLayoutEffect(() => {
    publishSharedBots(value);
  }, [value]);

  useEffect(
    () => () => {
      publishSharedBots(null);
      replaceBotTabStates(new Map());
    },
    [],
  );

  return <BotsContext.Provider value={value}>{props.children}</BotsContext.Provider>;
}

const noopSub = () => () => undefined;
const nullSnap = () => null;

/** Returns the Bots context when mounted inside `BotsProvider` (or via the lazy host store), or null otherwise. */
export function useOptionalBots(): BotsContextValue | null {
  const ctx = useContext(BotsContext);
  const shared = useSyncExternalStore(ctx ? noopSub : subscribeSharedBots, ctx ? nullSnap : getSharedBots);
  return ctx ?? shared;
}

/** Returns the Bots context (throws if used outside `BotsProvider`). */
export function useBots(): BotsContextValue {
  const ctx = useOptionalBots();
  if (!ctx) throw new Error("useBots must be used within BotsProvider");
  return ctx;
}
