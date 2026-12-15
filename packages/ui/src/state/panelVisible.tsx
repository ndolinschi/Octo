import { createContext, useContext, type ReactNode } from "react";

const PanelVisibleContext = createContext(true);

/** Tracks whether the enclosing kept-alive dock panel is currently shown (defaults to `true` outside a dock). */
export function PanelVisibleProvider({ visible, children }: { visible: boolean; children: ReactNode }) {
  return <PanelVisibleContext.Provider value={visible}>{children}</PanelVisibleContext.Provider>;
}

export function usePanelVisible(): boolean {
  return useContext(PanelVisibleContext);
}
