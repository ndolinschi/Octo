import { ShieldAlert } from "lucide-react";
import { useRef, useState, useSyncExternalStore } from "react";
import { formatRelative, timeAgo } from "../../lib/format";
import { usePhone } from "../../lib/phone";
import { useToolGuardBlocked } from "../../state/toolGuard";
import { IconButton } from "../primitives/IconButton";
import { ListRow } from "../primitives/ListRow";
import { Popover } from "../primitives/Popover";
import { Presence } from "../primitives/Presence";
import { Sheet } from "../primitives/Sheet";

function useNow(tickMs = 30_000): number {
  return useSyncExternalStore(
    (on) => {
      const id = window.setInterval(on, tickMs);
      return () => window.clearInterval(id);
    },
    () => Date.now(),
    () => Date.now(),
  );
}

function BlockedRow({ row, now }: { row: { tool: string; argsPreview?: string; reason: string; timestamp: string }; now: number }) {
  const rel = timeAgo(row.timestamp, now);
  const exact = formatRelative(row.timestamp, now);
  return (
    <ListRow
      title={row.tool}
      meta={
        <span className="flex flex-col gap-0.5 text-left">
          <span className="text-fg-2">{row.reason}</span>
          {row.argsPreview ? (
            <code className="block max-w-full truncate font-mono text-xs text-fg-3" title={row.argsPreview}>
              {row.argsPreview}
            </code>
          ) : null}
          <time className="text-xs text-fg-3" title={exact} dateTime={row.timestamp}>
            {rel}
          </time>
        </span>
      }
    />
  );
}

function PanelBody({ now }: { now: number }) {
  const { items, loaded } = useToolGuardBlocked();
  if (!loaded) {
    return <p className="px-3 py-2 text-sm text-fg-3">Loading blocked calls…</p>;
  }
  if (items.length === 0) {
    return (
      <p className="px-3 py-4 text-sm text-fg-3" data-tool-guard-empty>
        No blocked calls yet. When Tool Guard or a plugin stops a tool, it will show up here with the reason.
      </p>
    );
  }
  return (
    <ul className="flex max-h-72 flex-col gap-1 overflow-y-auto px-1 py-1" data-tool-guard-list>
      {items.map((row) => (
        <li key={row.id}>
          <BlockedRow row={row} now={now} />
        </li>
      ))}
    </ul>
  );
}

/** Composer chip: Tool Guard counter and blocked-call log (popover / phone sheet). */
export function ToolGuardChip() {
  const phone = usePhone();
  const now = useNow();
  const { count, loaded } = useToolGuardBlocked();
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const label = loaded && count > 0 ? `Tool Guard: ${count} blocked call${count === 1 ? "" : "s"}` : "Tool Guard: no blocked calls";

  return (
    <>
      <span className="relative inline-flex shrink-0">
        <IconButton
          ref={anchor}
          data-tool-guard-indicator
          icon={ShieldAlert}
          size="sm"
          label={label}
          title="Blocked tool calls — open log"
          aria-haspopup={phone ? "dialog" : "true"}
          aria-expanded={open}
          className={count > 0 ? "text-warn" : "text-fg-2"}
          onClick={() => setOpen(true)}
        />
        {count > 0 && (
          <span
            aria-hidden
            className="pointer-events-none absolute -top-0.5 -right-0.5 grid h-4 min-w-4 place-items-center rounded-full bg-warn px-1 text-[10px] leading-none font-semibold text-primary-fg tabular-nums"
          >
            {count > 99 ? "99+" : count}
          </span>
        )}
      </span>
      <Presence show={open}>
        {phone ? (
          <Sheet label="Tool Guard — blocked calls" onClose={() => setOpen(false)}>
            <div data-tool-guard-panel className="px-2 pb-3">
              <PanelBody now={now} />
            </div>
          </Sheet>
        ) : open ? (
          <Popover anchor={anchor} label="Tool Guard — blocked calls" onClose={() => setOpen(false)} className="w-96 max-w-[calc(100vw-1rem)] p-0">
            <div data-tool-guard-panel className="border-t border-line pt-1">
              <PanelBody now={now} />
            </div>
          </Popover>
        ) : null}
      </Presence>
    </>
  );
}
