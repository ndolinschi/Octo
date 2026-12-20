function urlKnob(name: string): string | null {
  if (typeof window === "undefined" || !window.location) return null;
  const search = window.location.search;
  if (!search) return null;
  return new URLSearchParams(search).get(name);
}

/** Playwright streaming throughput bench: `?streamBench=1` seeds a project and exposes `window.__octoStreamBench`. */
export function streamBenchFromUrl(): boolean {
  return urlKnob("streamBench") === "1";
}

/**
 * When `?streamLegacy=1`, disable RAF / display coalescing so the throughput script can measure an unbatched baseline
 * on the same build (before vs after table without checking out another commit).
 */
export function streamLegacyBatching(): boolean {
  return urlKnob("streamLegacy") === "1";
}
