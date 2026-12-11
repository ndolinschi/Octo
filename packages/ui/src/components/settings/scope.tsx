import type { Project } from "@octo/agent-client";
import { createContext, useCallback, useContext, useId, useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Select } from "../primitives/Select";
import { TitleAsideSlot } from "./pageContext";

type ScopeContextValue = {
  pick: string | null;
  choose(id: string): void;
};

const ScopeContext = createContext<ScopeContextValue | null>(null);

/** Keeps the chosen per-project scope across sections while Settings is open; resets on close or when `openProject` changes. */
export function ProjectScopeProvider({ openProject, children }: { openProject: string | null; children: ReactNode }) {
  const [state, setState] = useState<{ open: string | null; pick: string | null }>({ open: openProject, pick: null });
  const pick = state.open === openProject ? state.pick : null;
  const choose = useCallback((id: string) => setState({ open: openProject, pick: id }), [openProject]);
  const value = useMemo<ScopeContextValue>(() => ({ pick, choose }), [pick, choose]);
  return <ScopeContext.Provider value={value}>{children}</ScopeContext.Provider>;
}

/** Projects in a stable order (by name): a list must not reorder while a person edits one of them (B11). */
export const byName = (a: Pick<Project, "name">, b: Pick<Project, "name">) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" });

/**
 * B10: the one way per-project settings are chosen — a scope menu above the per-project groups (Models, Commands,
 * Memory, Budget). It starts on the project chosen last in Settings, else the one open in the app, else the first by name.
 */
export function useProjectScope(projects: readonly Project[], openProject: string | null) {
  const ctx = useContext(ScopeContext);
  const [local, setLocal] = useState<{ open: string | null; pick: string | null }>({ open: openProject, pick: null });
  const pick = ctx ? ctx.pick : local.open === openProject ? local.pick : null;
  const sorted = useMemo(() => [...projects].sort(byName), [projects]);
  const project = sorted.find((p) => p.id === pick) ?? sorted.find((p) => p.id === openProject) ?? sorted[0];
  const choose = useCallback(
    (id: string) => {
      if (ctx) ctx.choose(id);
      else setLocal({ open: openProject, pick: id });
    },
    [ctx, openProject],
  );
  return { sorted, project, choose };
}

/**
 * U1 (polish 2026-12): renders `children` at the right of the settings page's title row (`TitleAsideSlot`); outside the
 * page (no slot) it renders in place.
 */
export function TitleAside({ children }: { children: ReactNode }) {
  const slot = useContext(TitleAsideSlot);
  return slot ? createPortal(children, slot) : <>{children}</>;
}

/**
 * The scope menu (B10), U1 (polish 2026-12): one labelled select in the page's title row ("Settings for [project]"), not a
 * group of its own; the groups under it say in their captions whether they apply to all projects or to this one.
 * `extra` puts options before the projects (Models: the defaults).
 */
export function ScopePicker(props: {
  projects: readonly Project[];
  value: string;
  onChange(id: string): void;
  extra?: readonly { value: string; label: string }[];
}) {
  const id = useId();
  return (
    <TitleAside>
      <div data-project-scope className="flex min-w-0 items-center gap-2 max-settings:w-full">
        <label htmlFor={id} className="shrink-0 text-sm text-fg-3">
          Settings for
        </label>
        <div className="w-64 min-w-0 max-settings:w-auto max-settings:flex-1">
          <Select
            size="sm"
            id={id}
            label="Settings for"
            value={props.value}
            options={[
              ...(props.extra ?? []),
              ...props.projects.map((p) => ({ value: p.id, label: p.name, ...(props.extra?.length ? { group: "Projects" } : {}) })),
            ]}
            onChange={props.onChange}
          />
        </div>
      </div>
    </TitleAside>
  );
}
