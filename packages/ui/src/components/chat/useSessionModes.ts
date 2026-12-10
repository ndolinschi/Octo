import type { ModeEnforcement, ProjectMode, ProjectSession, SessionModeInfo, SessionModesResponse } from "@octo/agent-client";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useLatest } from "../../lib/hooks";
import {
  canonicalSessionMode,
  DEFAULT_SESSION_MODES,
  effectiveMode,
  findSessionMode,
  nextMode,
  nextSafeSessionMode,
  resolveAvailableModes,
  type FetchedSessionModes,
} from "../../lib/modes";
import { useApp } from "../../state/app";
import { subscribePluginBusEvents } from "../../state/pluginRuntimeBus";
import { useProject } from "../../state/project";
import type { ComposerMode } from "./Composer";

/**
 * The composer's mode chip. Against a harness with session modes (`getModes` / `setMode`, not the bots host) it lists
 * the session's available modes (built-ins, ACP native modes, mods; refetched when the session, the orchestrator model
 * or installed plugins/mods change) and switches them on the server. Against an older harness it falls back to the
 * legacy per-message `override` (Parity B3), which the caller sends with the next message and clears.
 */
export function useSessionModes(isBotsHost: boolean, activeSessionId: string | null, activeSession: ProjectSession | undefined) {
  const { health, bridge } = useApp();
  const { projectId, project, update, applySession } = useProject();
  const [pendingMode, setPendingMode] = useState<string | null>(null);
  const [sessionModes, setSessionModes] = useState<{
    scopeKey: string;
    res: SessionModesResponse;
    sessionModesRef: readonly SessionModeInfo[] | undefined;
  } | null>(null);
  const [modesTick, setModesTick] = useState(0);
  // Parity B3 legacy fallback: the mode chosen for the next message only when talking to an older harness without session modes.
  const [override, setOverride] = useState<ProjectMode | null>(null);
  const sessionBacked = Boolean(!isBotsHost && bridge.getModes && bridge.setMode);
  const modeScopeKey = `${projectId}:${activeSessionId ?? ""}`;
  const activeSessionModesRef = useLatest(activeSession?.available_modes);
  const legacyModeValue = effectiveMode(override, project?.mode);
  // Refresh per-session available modes when session, orchestrator model, or installed plugins/mods change.
  const orchestratorModel = project?.models.orchestrator;
  useEffect(() => {
    if (!sessionBacked || !bridge.getModes || health !== "online") return;
    let alive = true;
    void bridge
      .getModes(projectId)
      .then((res) => {
        if (alive) setSessionModes({ scopeKey: modeScopeKey, res, sessionModesRef: activeSessionModesRef.current });
      })
      .catch(() => {
        // Fall back to session record / DEFAULT_SESSION_MODES on older harnesses.
      });
    return () => {
      alive = false;
    };
  }, [sessionBacked, bridge, projectId, activeSessionId, modeScopeKey, orchestratorModel, health, modesTick, activeSessionModesRef]);
  useEffect(() => {
    if (!sessionBacked) return;
    return subscribePluginBusEvents((env) => {
      if (env.type === "modes.updated" || env.type === "plugin.activated" || env.type === "plugin.deactivated" || env.type === "plugin.uninstalled") {
        setModesTick((n) => n + 1);
      }
    });
  }, [sessionBacked]);
  const currentScopedModes = sessionModes?.scopeKey === modeScopeKey ? sessionModes : null;
  const availableModes: readonly SessionModeInfo[] = useMemo(() => {
    const fetched: FetchedSessionModes | null = currentScopedModes
      ? { scopeKey: currentScopedModes.scopeKey, modes: currentScopedModes.res.modes, sessionModesRef: currentScopedModes.sessionModesRef }
      : null;
    return resolveAvailableModes(fetched, modeScopeKey, activeSession?.available_modes);
  }, [currentScopedModes, modeScopeKey, activeSession?.available_modes]);

  const sessionModeValue = useMemo(
    () => canonicalSessionMode(pendingMode ?? (activeSession?.mode || currentScopedModes?.res.current_mode || project?.mode)),
    [pendingMode, activeSession?.mode, currentScopedModes?.res.current_mode, project?.mode],
  );

  const sessionEnforcement: ModeEnforcement = useMemo(() => {
    const matched = findSessionMode(availableModes, sessionModeValue);
    return activeSession?.mode_enforcement ?? matched?.enforcement ?? currentScopedModes?.res.enforcement ?? "octo";
  }, [activeSession?.mode_enforcement, availableModes, sessionModeValue, currentScopedModes?.res.enforcement]);

  const setSessionModeValue = useCallback(
    async (next: string, opts?: { confirmed?: boolean }) => {
      if (!bridge.setMode) return;
      setPendingMode(next);
      try {
        const res = await bridge.setMode(projectId, { mode: next, ...(opts?.confirmed ? { confirmed: true } : {}) });
        setSessionModes((prev) => {
          const prevModes = prev?.scopeKey === modeScopeKey ? prev.res.modes : [...availableModes];
          const nextModes = res.session?.available_modes ?? prevModes;
          return {
            scopeKey: modeScopeKey,
            res: {
              current_mode: res.current_mode,
              enforcement: res.enforcement,
              modes: nextModes,
            },
            sessionModesRef: res.session?.available_modes ?? activeSessionModesRef.current,
          };
        });
        if (res.session) applySession({ kind: "upsert", session: res.session });
      } finally {
        setPendingMode(null);
      }
    },
    [bridge, projectId, modeScopeKey, availableModes, applySession, activeSessionModesRef],
  );

  const modeApi = useMemo<ComposerMode | null>(() => {
    if (sessionBacked) {
      return {
        value: sessionModeValue,
        enforcement: sessionEnforcement,
        modes: availableModes,
        sessionBacked: true,
        isDefault: sessionModeValue === "default",
        busy: pendingMode !== null,
        choose: setSessionModeValue,
        cycle: () => {
          const next = nextSafeSessionMode(sessionModeValue, availableModes);
          if (next !== sessionModeValue) void setSessionModeValue(next).catch(() => undefined);
        },
      };
    }
    // Without plan approval the harness predates modes: no chip.
    if (!bridge.approvePlan) return null;
    const projectDefault = project?.mode ?? "agent";
    return {
      value: legacyModeValue,
      enforcement: "octo",
      modes: DEFAULT_SESSION_MODES,
      sessionBacked: false,
      isDefault: legacyModeValue === projectDefault,
      choose: (m) => setOverride(m as ProjectMode),
      cycle: () => setOverride((cur) => nextMode(effectiveMode(cur, project?.mode))),
      makeDefault: async () => {
        await update({ mode: legacyModeValue });
        setOverride(null);
      },
    };
  }, [
    sessionBacked,
    sessionModeValue,
    sessionEnforcement,
    availableModes,
    pendingMode,
    setSessionModeValue,
    bridge.approvePlan,
    legacyModeValue,
    project?.mode,
    update,
  ]);

  return { sessionBacked, modeApi, override, setOverride };
}
