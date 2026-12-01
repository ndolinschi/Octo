import assert from "node:assert/strict";
import test from "node:test";
import type { BotLibraryItem, BotLibraryKind } from "@octo/agent-client";
import { countLibraryFilters, formatByteSize, groupLibraryItems, isHtmlLibraryItem, LIBRARY_GROUP_PAGE_SIZE } from "./libraryGroups";

const NOW = Date.parse("2026-11-30T15:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function item(id: string, kind: BotLibraryKind, ageMs: number, pinned = false): BotLibraryItem {
  return {
    id,
    bot_id: "bot_octo",
    kind,
    title: `${id}.txt`,
    path_or_url: `bots/octo-bot/${id}.txt`,
    size_bytes: 1024,
    pinned,
    created_at: new Date(NOW - ageMs).toISOString(),
  };
}

test("groupLibraryItems: 'all' separates pinned items into Pinned and buckets others by recency", () => {
  const items: BotLibraryItem[] = [
    item("older-file", "file", 10 * DAY, false),
    item("pinned-old", "file", 14 * DAY, true),
    item("today-media", "media", 2 * HOUR, false),
    item("today-page", "page", 30 * 60 * 1000, false),
    item("week-file", "file", 3 * DAY, false),
    item("pinned-new", "media", 1 * HOUR, true),
  ];

  const groups = groupLibraryItems(items, "all", NOW);
  assert.deepEqual(
    groups.map((g) => ({ key: g.key, label: g.label, ids: g.items.map((x) => x.id) })),
    [
      { key: "pinned", label: "Pinned", ids: ["pinned-new", "pinned-old"] },
      { key: "today", label: "Today", ids: ["today-page", "today-media"] },
      { key: "week", label: "This week", ids: ["week-file"] },
      { key: "older", label: "Older", ids: ["older-file"] },
    ],
  );
});

test("groupLibraryItems: specific kind filters omit Pinned header and keep time buckets", () => {
  const items: BotLibraryItem[] = [
    item("m-new", "media", 1 * HOUR, true),
    item("m-week", "media", 2 * DAY, false),
    item("f-today", "file", 2 * HOUR, true),
    item("p-today", "page", 3 * HOUR, false),
    item("l-older", "link", 9 * DAY, false),
  ];

  const mediaGroups = groupLibraryItems(items, "media", NOW);
  assert.deepEqual(
    mediaGroups.map((g) => ({ key: g.key, ids: g.items.map((x) => x.id) })),
    [
      { key: "today", ids: ["m-new"] },
      { key: "week", ids: ["m-week"] },
    ],
  );

  const fileGroups = groupLibraryItems(items, "file", NOW);
  assert.deepEqual(
    fileGroups.map((g) => ({ key: g.key, ids: g.items.map((x) => x.id) })),
    [{ key: "today", ids: ["f-today"] }],
  );

  const pageGroups = groupLibraryItems(items, "page", NOW);
  assert.deepEqual(
    pageGroups.map((g) => ({ key: g.key, ids: g.items.map((x) => x.id) })),
    [
      { key: "today", ids: ["p-today"] },
      { key: "older", ids: ["l-older"] },
    ],
  );
});

test("groupLibraryItems: 'pinned' filter returns only pinned items grouped by time", () => {
  const items: BotLibraryItem[] = [
    item("unpinned", "file", 1 * HOUR, false),
    item("pin-today", "file", 2 * HOUR, true),
    item("pin-week", "page", 4 * DAY, true),
    item("pin-older", "media", 12 * DAY, true),
  ];

  const groups = groupLibraryItems(items, "pinned", NOW);
  assert.deepEqual(
    groups.map((g) => ({ key: g.key, ids: g.items.map((x) => x.id) })),
    [
      { key: "today", ids: ["pin-today"] },
      { key: "week", ids: ["pin-week"] },
      { key: "older", ids: ["pin-older"] },
    ],
  );
});

test("groupLibraryItems: handles empty input, invalid timestamps, future clock skew, and exact boundaries", () => {
  assert.deepEqual(groupLibraryItems([], "all", NOW), []);

  const invalid: BotLibraryItem = { ...item("bad-ts", "file", 0), created_at: "not-a-date" };
  const future = item("future", "file", -5 * 60 * 1000);
  const exactDay = item("exact-24h", "file", DAY);
  const justUnderDay = item("under-24h", "file", DAY - 1000);
  const exactWeek = item("exact-7d", "file", 7 * DAY);

  const groups = groupLibraryItems([invalid, future, exactDay, justUnderDay, exactWeek], "all", NOW);
  assert.deepEqual(
    groups.map((g) => ({ key: g.key, ids: g.items.map((x) => x.id) })),
    [
      { key: "today", ids: ["future", "under-24h"] },
      { key: "week", ids: ["exact-24h"] },
      { key: "older", ids: ["exact-7d", "bad-ts"] },
    ],
  );
});

test("countLibraryFilters counts all kinds and pinned items accurately", () => {
  const items: BotLibraryItem[] = [
    item("m1", "media", HOUR, true),
    item("f1", "file", HOUR, false),
    item("f2", "file", DAY, true),
    item("p1", "page", HOUR, false),
    item("l1", "link", DAY, false),
  ];

  assert.deepEqual(countLibraryFilters(items), {
    all: 5,
    media: 1,
    file: 2,
    page: 2,
    pinned: 2,
  });
  assert.equal(LIBRARY_GROUP_PAGE_SIZE, 5);
});

test("formatByteSize formats B, KB, MB, GB cleanly", () => {
  assert.equal(formatByteSize(0), "0 B");
  assert.equal(formatByteSize(512), "512 B");
  assert.equal(formatByteSize(2458), "2.4 KB");
  assert.equal(formatByteSize(28_400), "28 KB");
  assert.equal(formatByteSize(18_432_000), "17.6 MB");
  assert.equal(formatByteSize(2 * 1024 * 1024 * 1024), "2 GB");
});

test("isHtmlLibraryItem detects HTML pages by mime type or preview prefix", () => {
  assert.equal(isHtmlLibraryItem({ mime_type: "text/html" }), true);
  assert.equal(isHtmlLibraryItem({ preview_text: "<!DOCTYPE html><p>Hi</p>" }), true);
  assert.equal(isHtmlLibraryItem({ preview_text: "<html><body>Hi</body></html>" }), true);
  assert.equal(isHtmlLibraryItem({ mime_type: "text/markdown", preview_text: "# Hello" }), false);
  assert.equal(isHtmlLibraryItem({ preview_text: "" }), false);
});
