export type ComputerRef = {
  id: string;
  name: string;
  status: "online" | "offline" | "reconnecting" | "auth_error";
};

/**
 * Sidebar section heading for a connected computer:
 * `Sessions · Mac` in flat Sessions view, `Projects · Mac` in Tree/Projects views.
 */
export function computerSectionLabel(mode: "sessions" | "tree" | "projects", computerName: string): string {
  return mode === "sessions" ? `Sessions · ${computerName}` : `Projects · ${computerName}`;
}

/** Finds the computer metadata owning `projectId`, or `null` when unknown/unscoped. */
export function findComputerForProject<T extends ComputerRef>(
  computers: readonly T[] | undefined,
  computerOfProject: ((projectId: string) => string | null) | undefined,
  projectId: string,
): T | null {
  if (!computers?.length || !computerOfProject) return null;
  const cid = computerOfProject(projectId);
  if (!cid) return null;
  return computers.find((c) => c.id === cid) ?? null;
}

/** Returns the owning computer's display name only when multiple computers are connected. */
export function computerNameForProject(
  computers: readonly ComputerRef[] | undefined,
  computerOfProject: ((projectId: string) => string | null) | undefined,
  projectId: string,
): string | null {
  if (!computers || computers.length <= 1) return null;
  return findComputerForProject(computers, computerOfProject, projectId)?.name ?? null;
}

/**
 * Partitions projects or sessions into ordered buckets per connected computer.
 * Items whose project cannot be attributed to a known computer fall back to the first computer.
 */
export function groupByComputer<T>(
  items: readonly T[],
  computers: readonly ComputerRef[],
  getProjectId: (item: T) => string,
  computerOfProject?: (projectId: string) => string | null,
): Map<string, T[]> {
  const buckets = new Map<string, T[]>();
  for (const c of computers) buckets.set(c.id, []);
  const fallbackId = computers[0]?.id;
  for (const item of items) {
    const cid = computerOfProject?.(getProjectId(item)) ?? null;
    const bucket = (cid ? buckets.get(cid) : undefined) ?? (fallbackId ? buckets.get(fallbackId) : undefined);
    if (bucket) bucket.push(item);
  }
  return buckets;
}

/** Parses persisted `{ [computerId]: boolean }` collapsed section state. */
export function parseClosedComputers(parsed: unknown): Record<string, boolean> {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  return Object.fromEntries(Object.entries(parsed).filter((e): e is [string, boolean] => typeof e[1] === "boolean"));
}

/** Collision-free key for a session across multiple computers (`projectId` is host-scoped). */
export function sessionItemKey(projectId: string, sessionId: string): string {
  return `${projectId}:${sessionId}`;
}
