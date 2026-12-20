import { createElement, Profiler, type ReactNode } from "react";

const counters: Record<string, number> = {};

/** True when the URL carries `?bench=renders` (Playwright render-perf.mjs). */
export function benchEnabled(): boolean {
  if (typeof window === "undefined") return false;
  const search = window.location?.search;
  if (!search) return false;
  return new URLSearchParams(search).get("bench") === "renders";
}

export function benchOnRender(id: string): void {
  counters[id] = (counters[id] ?? 0) + 1;
}

export function benchSnapshot(): Record<string, number> {
  return { ...counters };
}

export function benchReset(): void {
  for (const k of Object.keys(counters)) delete counters[k];
}

const api = { snapshot: benchSnapshot, reset: benchReset };

declare global {
  interface Window {
    __octoBench?: typeof api;
  }
}

export function installBenchGlobal(): void {
  if (benchEnabled()) window.__octoBench = api;
}

/** Wraps `children` in a React `Profiler` when bench mode is on. */
export function BenchProfile(props: { id: string; children: ReactNode }) {
  if (!benchEnabled()) return props.children;
  return createElement(Profiler, { id: props.id, onRender: () => benchOnRender(props.id) }, props.children);
}
