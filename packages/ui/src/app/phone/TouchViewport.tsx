import { useTouchHelpers } from "./useTouchHelpers";
import { useVisualViewport } from "./useVisualViewport";

/** Tracks the iPad/tablet visual viewport and touch helpers (scrim click-through guard and long-press tooltips/menus). */
export function TouchViewport() {
  useVisualViewport();
  const tip = useTouchHelpers();
  if (!tip) return null;
  return (
    <div
      role="status"
      data-phone-tip
      className="octo-fade octo-phone-tip fixed inset-x-4 z-[70] rounded-xl bg-overlay px-4 py-3 text-sm whitespace-pre-line text-fg shadow-pop"
    >
      {tip}
    </div>
  );
}
