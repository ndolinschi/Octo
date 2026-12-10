import type { ExtensionSlotName } from "@octo/agent-client";
import { useCallback, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { getSlotSnapshot, subscribeSlot, type PluginSlotContext, type SlotContribution } from "../../state/pluginSlots";
import { PluginErrorBoundary } from "./PluginErrorBoundary";

export type PluginSlotProps = {
  name: ExtensionSlotName;
  pluginId?: string | undefined;
  context?: (Omit<PluginSlotContext, "slot"> & { slot?: ExtensionSlotName | undefined }) | undefined;
  fallback?: ReactNode;
  /**
   * Controls how `fallback` interacts with plugin contributions:
   * - `"replace"`: renders `fallback` only when 0 contributions exist (default for most slots)
   * - `"alongside"`: renders `fallback` followed by plugin contributions (default for `chat.tool.result`)
   */
  mode?: "replace" | "alongside" | undefined;
  className?: string | undefined;
};

function SlotItem({ item, context }: { item: SlotContribution; context: PluginSlotContext }) {
  const rendered = item.render(context);
  if (rendered === null || rendered === undefined || rendered === false) return null;
  return rendered as ReactNode;
}

/**
 * Renders deterministically ordered contributions for `name` using `useSyncExternalStore`.
 * Produces zero extra wrapper DOM when empty (or when `className` is omitted).
 */
export function PluginSlot({ name, pluginId, context, fallback = null, mode, className }: PluginSlotProps) {
  const subscribe = useCallback((cb: () => void) => subscribeSlot(name, cb), [name]);
  const getSnapshot = useCallback(() => getSlotSnapshot(name), [name]);
  const contributions = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const filtered = useMemo(
    () => (pluginId === undefined ? contributions : contributions.filter((item) => item.pluginId === pluginId)),
    [contributions, pluginId],
  );

  const slotContext = useMemo<PluginSlotContext>(() => ({ ...context, slot: name }), [context, name]);

  if (filtered.length === 0) {
    return fallback ?? null;
  }

  const effectiveMode = mode ?? (name === "chat.tool.result" ? "alongside" : "replace");
  const renderedItems = filtered.map((item) => (
    <PluginErrorBoundary key={`${item.pluginId}:${item.id}`} pluginId={item.pluginId} slot={name}>
      <SlotItem item={item} context={slotContext} />
    </PluginErrorBoundary>
  ));

  const body = className ? <div className={className}>{renderedItems}</div> : renderedItems;
  if (effectiveMode === "alongside" && Boolean(fallback)) {
    return (
      <>
        {fallback}
        {body}
      </>
    );
  }
  return <>{body}</>;
}
