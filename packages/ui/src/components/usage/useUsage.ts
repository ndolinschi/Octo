import type { Limit, PluginAgent, UsageReport } from "@octo/agent-client";
import { useCallback, useEffect, useRef, useState } from "react";
import { errorMessage } from "../../lib/format";
import { useLatest } from "../../lib/hooks";
import { periodRange } from "../../lib/usage/model";
import { SESSION_STARTED_AT, type UsageView } from "../../lib/usageView";
import { useAppBridge } from "../../state/app";
import { useProject } from "../../state/project";

/** Limits are re-read this often while the tab is mounted (the harness keeps only the latest headers). */
const LIMITS_POLL_MS = 15_000;

export type Load<T> = { status: "loading" } | { status: "error"; message: string } | { status: "ok"; value: T };

export type UsageData = { days: UsageReport; models: UsageReport; breakdown: UsageReport };

/**
 * The Usage tab's reports (`getUsage` by day, by model, and by agent for one project or by project for all) over the
 * chosen period, re-read when the period or scope changes and after each finished turn of the open project while
 * `active` (deferred via a dirty flag when hidden or on the Limits view).
 */
export function useUsageReports(view: Pick<UsageView, "period" | "scope">, active = true): { load: Load<UsageData>; retry(): void } {
  const bridge = useAppBridge();
  const { projectId, onEvent } = useProject();
  const [load, setLoad] = useState<Load<UsageData>>({ status: "loading" });
  const [tick, setTick] = useState(0);
  const activeRef = useLatest(active);
  const dirtyRef = useRef(true);
  const fetchedRef = useRef<{ bridge: typeof bridge; key: string } | null>(null);

  useEffect(
    () =>
      onEvent((e) => {
        if (e.type !== "turn.finished") return;
        dirtyRef.current = true;
        if (activeRef.current) setTick((t) => t + 1);
      }),
    [onEvent, activeRef],
  );

  useEffect(() => {
    if (!active) return;
    const key = `${projectId}\n${view.period}\n${view.scope}\n${tick}`;
    if (!dirtyRef.current && fetchedRef.current?.bridge === bridge && fetchedRef.current.key === key) return;
    let cancelled = false;
    const range = periodRange(view.period, Date.now(), SESSION_STARTED_AT);
    const scope = view.scope === "project" ? { project: projectId } : {};
    Promise.all([
      bridge.getUsage({ ...range, ...scope, group: "day" }),
      bridge.getUsage({ ...range, ...scope, group: "model" }),
      bridge.getUsage({ ...range, ...scope, group: view.scope === "project" ? "agent" : "project" }),
    ]).then(
      ([days, models, breakdown]) => {
        if (cancelled) return;
        dirtyRef.current = false;
        fetchedRef.current = { bridge, key };
        setLoad({ status: "ok", value: { days, models, breakdown } });
      },
      (e: unknown) => {
        if (cancelled) return;
        dirtyRef.current = true;
        setLoad({ status: "error", message: errorMessage(e) });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [bridge, projectId, view.period, view.scope, tick, active]);

  const retry = useCallback(() => {
    dirtyRef.current = true;
    setLoad({ status: "loading" });
    setTick((t) => t + 1);
  }, []);

  return { load, retry };
}

/**
 * Rate limits from `getLimits()` (re-read every 15 s while `shown`: the tab visible and the page not hidden — decision
 * 36) and the available ACP agents (for the plan-limits note).
 */
export function useLimits(shown: boolean): { limits: Load<Limit[]>; agents: PluginAgent[]; agentsRead: boolean; retry(): void } {
  const bridge = useAppBridge();
  const [limits, setLimits] = useState<Load<Limit[]>>({ status: "loading" });
  const [agents, setAgents] = useState<PluginAgent[]>([]);
  const [agentsRead, setAgentsRead] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!shown) return;
    let cancelled = false;
    const read = () =>
      bridge.getLimits().then(
        (value) => !cancelled && setLimits({ status: "ok", value }),
        (e: unknown) => !cancelled && setLimits({ status: "error", message: errorMessage(e) }),
      );
    void read();
    const id = window.setInterval(() => void read(), LIMITS_POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [bridge, shown, attempt]);
  useEffect(() => {
    let cancelled = false;
    // Without the plugin list the note simply names no agents.
    bridge.listPlugins().then(
      (plugins) => {
        if (cancelled) return;
        setAgents(plugins.flatMap((p) => p.agents).filter((a) => a.available));
        setAgentsRead(true);
      },
      () => !cancelled && setAgentsRead(true),
    );
    return () => {
      cancelled = true;
    };
  }, [bridge]);
  const retry = () => {
    setLimits({ status: "loading" });
    setAttempt((n) => n + 1);
  };
  return { limits, agents, agentsRead, retry };
}
