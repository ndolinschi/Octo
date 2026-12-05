import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { UsageReport } from "@octo/agent-client";
import { dayLabel, UsageByDay } from "./UsageViews";

test("dayLabel returns stable formatted UTC dates across cached calls", () => {
  const first = dayLabel("2026-11-15");
  const second = dayLabel("2026-11-15");
  assert.equal(first, second);
  assert.match(first, /Nov.*15|15.*Nov/);
  assert.notEqual(dayLabel("2026-11-16"), first);
});

test("UsageByDay renders chart and table with unsorted day buckets", () => {
  const days: UsageReport = {
    from: "2026-11-01",
    to: "2026-12-01",
    group: "day",
    buckets: [
      {
        key: "2026-11-16",
        label: "2026-11-16",
        input_tokens: 1000,
        output_tokens: 500,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        cost_usd: 0.1,
        cost_estimated: false,
        requests: 2,
      },
      {
        key: "2026-11-10",
        label: "2026-11-10",
        input_tokens: 2000,
        output_tokens: 800,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        cost_usd: 0.2,
        cost_estimated: false,
        requests: 4,
      },
    ],
    total: {
      key: "total",
      label: "total",
      input_tokens: 3000,
      output_tokens: 1300,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      cost_usd: 0.3,
      cost_estimated: false,
      requests: 6,
    },
  };
  const html = renderToStaticMarkup(
    createElement(UsageByDay, {
      load: { status: "ok", value: { days, models: days, breakdown: days } },
      view: { segment: "day", period: "30d", scope: "project", roles: false },
      shown: false,
      onRetry: () => undefined,
    }),
  );
  assert.match(html, /Tokens per day/);
  assert.match(html, /2 days with usage/);
});
