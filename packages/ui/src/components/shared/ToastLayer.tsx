import { CircleAlert, CircleCheck, Info, TriangleAlert, X, type LucideIcon } from "lucide-react";
import { useSyncExternalStore } from "react";
import { cn } from "../../lib/cn";
import { dismissToast, getToastsSnapshot, subscribeToasts, type ToastTone } from "../../state/toasts";
import { Button } from "../primitives/Button";
import { Glyph } from "../primitives/Glyph";

const TONE: Record<ToastTone, { icon: LucideIcon; text: string; glyph: string }> = {
  info: { icon: Info, text: "text-fg", glyph: "text-fg-3" },
  ok: { icon: CircleCheck, text: "text-ok", glyph: "text-ok" },
  warn: { icon: TriangleAlert, text: "text-warn", glyph: "text-warn" },
  err: { icon: CircleAlert, text: "text-err", glyph: "text-err" },
};

/**
 * Fixed corner toast stack for runtime plugin notifications and host feedback.
 * Styled exclusively with `--octo-*` tokens (`bg-overlay`, `shadow-pop`; tone on icon/text only).
 */
export function ToastLayer() {
  const items = useSyncExternalStore(subscribeToasts, getToastsSnapshot, getToastsSnapshot);
  if (items.length === 0) return null;

  return (
    <aside
      aria-label="Notifications"
      data-toast-layer
      className="pointer-events-none fixed right-3 bottom-8 z-50 flex w-80 max-w-[calc(100vw-24px)] flex-col gap-2"
    >
      {items.map((item) => {
        const tone = TONE[item.tone];
        return (
          <div
            key={item.id}
            data-toast={item.id}
            data-tone={item.tone}
            role={item.tone === "err" ? "alert" : "status"}
            className="pointer-events-auto flex items-start gap-2 rounded-xl bg-overlay p-card text-sm text-fg shadow-pop"
          >
            <span aria-hidden className="grid h-5 shrink-0 place-items-center">
              <Glyph icon={tone.icon} size={16} className={tone.glyph} />
            </span>
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              {item.title && <p className={cn("text-heading break-words", tone.text)}>{item.title}</p>}
              <p className="text-xs break-words text-fg-2">{item.message}</p>
            </div>
            <Button
              variant="quiet"
              size="xs"
              icon={X}
              aria-label={`Dismiss ${item.title ?? "notification"}`}
              onClick={() => dismissToast(item.id)}
              className="-mt-0.5 -mr-1 shrink-0"
            />
          </div>
        );
      })}
    </aside>
  );
}
