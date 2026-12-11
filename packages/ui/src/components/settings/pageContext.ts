import { createContext } from "react";
import { createRequiredContext } from "../../lib/context";

/**
 * U1 (polish 2026-12): the element at the right of the page's title row; a section puts its project picker there through
 * `TitleAside` (scope.tsx). Null outside the settings page (the picker then renders where it stands).
 */
export const TitleAsideSlot = createContext<HTMLElement | null>(null);

/** What the settings page gets from the app shell: the connect sheet (another feature) and a restart, when the host has one. */
export type SettingsActions = {
  /** Opens the connect sheet of a provider (`anthropic-api`, `octo-router`, an agent id) or of the router's upstream key. */
  connect(target: string): void;
  restart: (() => void) | undefined;
};

const ctx = createRequiredContext<SettingsActions>("useSettingsActions");
export const SettingsActionsProvider = ctx.Provider;
export const useSettingsActions = ctx.useRequired;
