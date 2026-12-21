import { createElement, Profiler, type ProfilerOnRenderCallback, type ReactNode } from "react";

const counters: Record<string, number> = {};

/** Parsed once from `initBenchProfiling`; false in production bundles without `?bench=renders`. */
let benchRenderProfiling = false;

const api = { snapshot: benchSnapshot, reset: benchReset };

declare global {
  interface Window {
    __octoBench?: typeof api;
  }
}

export function benchSnapshot(): Record<string, number> {
  return { ...counters };
}

export function benchReset(): void {
  for (const k of Object.keys(counters)) delete counters[k];
}

/** Call once at app start (demo or dev only). Parses `?bench=renders` a single time. */
export function initBenchProfiling(demo: boolean): void {
  if (typeof window === "undefined") return;
  if (!import.meta.env.DEV && !demo) {
    benchRenderProfiling = false;
    return;
  }
  const search = window.location.search;
  benchRenderProfiling = search.length > 0 && new URLSearchParams(search).get("bench") === "renders";
  if (benchRenderProfiling) window.__octoBench = api;
}

export function benchEnabled(): boolean {
  return benchRenderProfiling;
}

export const benchOnRender: ProfilerOnRenderCallback = (id) => {
  counters[id] = (counters[id] ?? 0) + 1;
};

/** Wraps `children` in a React `Profiler` when bench mode is on. */
export function BenchProfile(props: { id: string; children: ReactNode }) {
  if (!benchRenderProfiling) return props.children;
  return createElement(Profiler, { id: props.id, onRender: benchOnRender }, props.children);
}
