import { queueCountLabel } from "../../lib/v7/queue";

/** The old count on the send button; the queue now says "N queued" in its own header (decision 91h), the composer no longer mounts this. */
export function QueueBadge({ count }: { count: number }) {
  if (count <= 0) return null;
  return (
    <span
      aria-label={queueCountLabel(count)}
      className="pointer-events-none absolute -top-1 -right-1 grid h-4 min-w-4 place-items-center rounded-full bg-primary px-1 text-xs leading-none font-medium text-primary-fg tabular-nums"
    >
      {count}
    </span>
  );
}
