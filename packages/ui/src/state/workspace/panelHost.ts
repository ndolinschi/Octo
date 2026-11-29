import { parseTab, type Group, type TabId } from "./layout";

export const isFileTab = (t: TabId): boolean => {
  const ref = parseTab(t);
  return ref?.kind === "file" || (ref?.kind === "tool" && ref.tool === "files");
};

export type PanelEntry = {
  /** Permanent React key & DOM slot key — never changes while the tab/shell stays open. */
  key: string;
  groupId: string;
  tab: TabId;
  isFileShell: boolean;
};

export type PanelHostState = {
  entries: readonly PanelEntry[];
  visited: ReadonlySet<TabId>;
  nextShell: number;
};

export const initPanelHost = (groups: readonly Group[]): PanelHostState => reconcilePanelHost({ entries: [], visited: new Set(), nextShell: 1 }, groups);

/**
 * Keeps mounted dock panels at permanent keys and array indices across strip reorders, cross-group moves, and splits
 * so iframes (`BrowserTab`), terminals, Monaco editors, and chats never unmount or move in the DOM.
 */
export function reconcilePanelHost(prev: PanelHostState, groups: readonly Group[]): PanelHostState {
  const owner = new Map<TabId, string>();
  for (const g of groups) for (const t of g.tabs) owner.set(t, g.id);

  let visChanged = false;
  const visited = new Set<TabId>();
  for (const t of prev.visited) {
    if (owner.has(t)) visited.add(t);
    else visChanged = true;
  }
  for (const g of groups) {
    if (!visited.has(g.active)) {
      visited.add(g.active);
      visChanged = true;
    }
  }

  const wantFile = new Map<string, TabId>();
  for (const g of groups) {
    const kept = prev.entries.find((e) => e.isFileShell && e.groupId === g.id && g.tabs.includes(e.tab))?.tab;
    const tab = isFileTab(g.active) ? g.active : (kept ?? g.tabs.find((t) => visited.has(t) && isFileTab(t)));
    if (tab) wantFile.set(g.id, tab);
  }

  const claimed = new Set<string>();
  const assigned = new Map<string, { groupId: string; tab: TabId }>();
  const orphans: PanelEntry[] = [];
  for (const e of prev.entries) {
    if (!e.isFileShell) continue;
    const tab = wantFile.get(e.groupId);
    if (tab) {
      claimed.add(e.groupId);
      assigned.set(e.key, { groupId: e.groupId, tab });
    } else {
      orphans.push(e);
    }
  }
  for (const e of orphans) {
    const moved = owner.get(e.tab);
    const target = moved && wantFile.has(moved) && !claimed.has(moved) ? moved : [...wantFile.keys()].find((gid) => !claimed.has(gid));
    const tab = target ? wantFile.get(target) : undefined;
    if (target && tab) {
      claimed.add(target);
      assigned.set(e.key, { groupId: target, tab });
    }
  }

  const next: PanelEntry[] = [];
  const seen = new Set<TabId>();
  let changed = false;
  for (const e of prev.entries) {
    if (e.isFileShell) {
      const a = assigned.get(e.key);
      if (!a) {
        changed = true;
      } else if (a.groupId === e.groupId && a.tab === e.tab) {
        next.push(e);
      } else {
        next.push({ key: e.key, groupId: a.groupId, tab: a.tab, isFileShell: true });
        changed = true;
      }
    } else {
      const gid = owner.get(e.tab);
      if (!gid) {
        changed = true;
      } else {
        seen.add(e.tab);
        if (gid === e.groupId) {
          next.push(e);
        } else {
          next.push({ key: e.key, groupId: gid, tab: e.tab, isFileShell: false });
          changed = true;
        }
      }
    }
  }

  let nextShell = prev.nextShell;
  for (const [gid, tab] of wantFile) {
    if (!claimed.has(gid)) {
      next.push({ key: `file-shell-${nextShell++}`, groupId: gid, tab, isFileShell: true });
      changed = true;
    }
  }
  for (const t of visited) {
    const gid = !isFileTab(t) && !seen.has(t) ? owner.get(t) : undefined;
    if (gid) {
      next.push({ key: t, groupId: gid, tab: t, isFileShell: false });
      changed = true;
    }
  }

  return !changed && !visChanged ? prev : { entries: changed ? next : prev.entries, visited: visChanged ? visited : prev.visited, nextShell };
}
