import { ShieldAlert } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { formatRelative, timeAgo } from "../../lib/format";
import { usePhone } from "../../lib/phone";
import { useToolGuardBlocked } from "../../state/toolGuard";
import { IconButton } from "../primitives/IconButton";
import { Popover } from "../primitives/Popover";
import { Presence } from "../primitives/Presence";
import { Sheet } from "../primitives/Sheet";

function useNowWhileOpen(open: boolean, tickMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), tickMs);
    return () => window.clearInterval(id);
  }, [open, tickMs]);
  return now;
}

function BlockedRow({ row, now }: { row: { tool: string; argsPreview?: string; reason: string; timestamp: string }; now: number }) {
  const rel = timeAgo(row.timestamp, now);
  const exact = formatRelative(row.timestamp, now);
  return (
    <div className="flex min-w-0 flex-col gap-1.5 px-2 py-2.5" data-tool-guard-row>
      <div className="flex min-w-0 items-start justify-between gap-3">
        <span className="min-w-0 truncate text-sm font-medium text-fg" data-tool-guard-tool>
          {row.tool}
        </span>
        <time className="shrink-0 text-xs leading-4 text-fg-3 tabular-nums" data-tool-guard-time title={exact} dateTime={row.timestamp}>
          {rel}
        </time>
      </div>
      <p className="text-sm leading-snug break-words text-fg-2" data-tool-guard-reason>
        {row.reason}
      </p>
      {row.argsPreview ? (
        <code className="block max-w-full truncate font-mono text-xs leading-4 text-fg-3" title={row.argsPreview} data-tool-guard-args>
          {row.argsPreview}
        </code>
      ) : null}
    </div>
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
    <ul className="flex max-h-72 flex-col divide-y divide-line overflow-y-auto py-1" data-tool-guard-list>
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
  const { count, loaded } = useToolGuardBlocked();
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const now = useNowWhileOpen(open);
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
          onClick={() => setOpen((v) => !v)}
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
            <div data-tool-guard-panel className="bg-raised px-1 pb-3 text-fg">
              <PanelBody now={now} />
            </div>
          </Sheet>
        ) : open ? (
          <Popover anchor={anchor} label="Tool Guard — blocked calls" onClose={() => setOpen(false)} className="w-96 max-w-[calc(100vw-1rem)] p-0">
            <div data-tool-guard-panel className="border-t border-line bg-raised pt-1 text-fg">
              <PanelBody now={now} />
            </div>
          </Popover>
        ) : null}
      </Presence>
    </>
  );
}
