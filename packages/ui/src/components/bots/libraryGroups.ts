import type { BotLibraryItem } from "@octo/agent-client";

export type LibraryFilter = "all" | "media" | "file" | "page" | "pinned";

export type LibraryGroupKey = "pinned" | "today" | "week" | "older";

export type LibraryGroup = {
  key: LibraryGroupKey;
  label: string;
  items: BotLibraryItem[];
};

export const LIBRARY_GROUP_PAGE_SIZE = 5;

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;

const GROUP_LABELS: Record<LibraryGroupKey, string> = {
  pinned: "Pinned",
  today: "Today",
  week: "This week",
  older: "Older",
};

const GROUP_ORDER: readonly LibraryGroupKey[] = ["pinned", "today", "week", "older"];

function matchesFilter(item: BotLibraryItem, filter: LibraryFilter): boolean {
  switch (filter) {
    case "all":
      return true;
    case "media":
      return item.kind === "media";
    case "file":
      return item.kind === "file";
    case "page":
      return item.kind === "page" || item.kind === "link";
    case "pinned":
      return item.pinned;
  }
}

function timeBucket(createdAt: string, nowMs: number): Exclude<LibraryGroupKey, "pinned"> {
  const ts = Date.parse(createdAt);
  if (Number.isNaN(ts)) return "older";
  const diff = nowMs - ts;
  if (diff < DAY_MS) return "today";
  if (diff < WEEK_MS) return "week";
  return "older";
}

function compareNewest(a: BotLibraryItem, b: BotLibraryItem): number {
  const ta = Date.parse(a.created_at);
  const tb = Date.parse(b.created_at);
  const aValid = !Number.isNaN(ta);
  const bValid = !Number.isNaN(tb);
  if (aValid && bValid && ta !== tb) return tb - ta;
  if (aValid !== bValid) return aValid ? -1 : 1;
  return a.id.localeCompare(b.id);
}

/**
 * Pure grouping helper for the Bot Inspector's Library tab.
 * Filters items and buckets them into `Pinned` (only when viewing `all`), `Today`, `This week`, and `Older`,
 * sorted newest-first inside each non-empty group.
 */
export function groupLibraryItems(items: readonly BotLibraryItem[], filter: LibraryFilter, nowMs: number): LibraryGroup[] {
  const buckets: Record<LibraryGroupKey, BotLibraryItem[]> = {
    pinned: [],
    today: [],
    week: [],
    older: [],
  };

  for (const item of items) {
    if (!matchesFilter(item, filter)) continue;
    if (filter === "all" && item.pinned) {
      buckets.pinned.push(item);
    } else {
      buckets[timeBucket(item.created_at, nowMs)].push(item);
    }
  }

  const groups: LibraryGroup[] = [];
  for (const key of GROUP_ORDER) {
    const list = buckets[key];
    if (list.length === 0) continue;
    list.sort(compareNewest);
    groups.push({ key, label: GROUP_LABELS[key], items: list });
  }
  return groups;
}

/** Counts items per filter tab without mutating the source array. */
export function countLibraryFilters(items: readonly BotLibraryItem[]): Record<LibraryFilter, number> {
  let media = 0;
  let file = 0;
  let page = 0;
  let pinned = 0;
  for (const item of items) {
    if (item.kind === "media") media += 1;
    else if (item.kind === "file") file += 1;
    else page += 1;
    if (item.pinned) pinned += 1;
  }
  return { all: items.length, media, file, page, pinned };
}

/** Formats byte counts concisely for library items and workspace disk usage (e.g. `512 B`, `4.7 KB`, `17.6 MB`). */
export function formatByteSize(bytes: number): string {
  const safe = Math.max(0, Number.isFinite(bytes) ? bytes : 0);
  if (safe < 1024) return `${Math.round(safe)} B`;
  const kb = safe / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1).replace(/\.0$/, "") : Math.round(kb)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1).replace(/\.0$/, "")} MB`;
  const gb = mb / 1024;
  return `${gb.toFixed(1).replace(/\.0$/, "")} GB`;
}
