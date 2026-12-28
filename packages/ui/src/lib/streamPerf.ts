type StreamPerfKnobs = { streamBench: boolean; streamLegacy: boolean };

let cachedSearch: string | null | undefined;
let cachedKnobs: StreamPerfKnobs | null = null;

function readKnobs(): StreamPerfKnobs {
  if (typeof window === "undefined") return { streamBench: false, streamLegacy: false };
  const loc = window.location;
  if (!loc) return { streamBench: false, streamLegacy: false };
  const search = loc.search;
  if (cachedKnobs !== null && cachedSearch === search) return cachedKnobs;
  cachedSearch = search;
  if (!search) {
    cachedKnobs = { streamBench: false, streamLegacy: false };
    return cachedKnobs;
  }
  const q = new URLSearchParams(search);
  const streamBench = q.get("streamBench") === "1";
  const demo = q.has("demo");
  const allowLegacy = (import.meta.env?.DEV ?? false) || demo;
  const streamLegacy = allowLegacy && q.get("streamLegacy") === "1";
  cachedKnobs = { streamBench, streamLegacy };
  return cachedKnobs;
}

/** Playwright streaming throughput bench: `?streamBench=1` seeds a project and exposes `window.__octoStreamBench`. */
export function streamBenchFromUrl(): boolean {
  return readKnobs().streamBench;
}

/**
 * When `?streamLegacy=1` in dev or demo (`?demo`), disable RAF / display coalescing for throughput baseline runs.
 * Parsed once per `location.search`; ignored in production builds without `demo`.
 */
export function streamLegacyBatching(): boolean {
  return readKnobs().streamLegacy;
}
