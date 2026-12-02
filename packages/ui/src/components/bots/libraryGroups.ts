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

type DecoratedItem = { item: BotLibraryItem; ts: number; valid: boolean };

function compareNewest(a: DecoratedItem, b: DecoratedItem): number {
  if (a.valid && b.valid && a.ts !== b.ts) return b.ts - a.ts;
  if (a.valid !== b.valid) return a.valid ? -1 : 1;
  return a.item.id.localeCompare(b.item.id);
}

/**
 * Pure grouping helper for the Bot Inspector's Library tab.
 * Filters items and buckets them into `Pinned` (only when viewing `all`), `Today`, `This week`, and `Older`,
 * sorted newest-first inside each non-empty group.
 */
export function groupLibraryItems(items: readonly BotLibraryItem[], filter: LibraryFilter, nowMs: number): LibraryGroup[] {
  const buckets: Record<LibraryGroupKey, DecoratedItem[]> = {
    pinned: [],
    today: [],
    week: [],
    older: [],
  };

  for (const item of items) {
    if (!matchesFilter(item, filter)) continue;
    const ts = Date.parse(item.created_at);
    const valid = !Number.isNaN(ts);
    const entry: DecoratedItem = { item, ts, valid };
    if (filter === "all" && item.pinned) {
      buckets.pinned.push(entry);
    } else if (!valid) {
      buckets.older.push(entry);
    } else {
      const diff = nowMs - ts;
      buckets[diff < DAY_MS ? "today" : diff < WEEK_MS ? "week" : "older"].push(entry);
    }
  }

  const groups: LibraryGroup[] = [];
  for (const key of GROUP_ORDER) {
    const list = buckets[key];
    if (list.length === 0) continue;
    list.sort(compareNewest);
    groups.push({ key, label: GROUP_LABELS[key], items: list.map((d) => d.item) });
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

export function isHtmlLibraryItem(item: Pick<BotLibraryItem, "mime_type" | "preview_text">): boolean {
  if (item.mime_type === "text/html") return true;
  const trimmed = item.preview_text?.trim().toLowerCase() ?? "";
  return trimmed.startsWith("<!doctype") || trimmed.startsWith("<html");
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) < 32) return true;
  }
  return false;
}

export function isHttpUrl(value: string): boolean {
  const trimmed = value.trim();
  return !hasControlChars(trimmed) && /^https?:\/\//i.test(trimmed);
}

/** Allow only http(s), raster data:image/ (blocking SVG), or relative paths (reject javascript:, data:text/html, protocol-relative //, etc.). */
export function isSafeMediaUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || hasControlChars(trimmed)) return false;
  if (/^https?:\/\//i.test(trimmed)) return true;
  if (/^data:image\/(png|jpeg|jpg|webp|gif|avif);/i.test(trimmed)) return true;
  if (trimmed.startsWith("//")) return false;
  return !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed);
}
