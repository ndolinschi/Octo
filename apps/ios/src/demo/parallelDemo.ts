import type { Bridge, BridgeEvent, Project, ProjectSummary, SubscribeHandlers } from "@octo/agent-client";
export { DEMO_HOSTS } from "./parallelDemoConstants";

const MAC2_RENAMES = ["Studio API", "iOS Companion", "Design System"] as const;

function wrapMac2DemoBridge(inner: Bridge): Bridge {
  const renamed = new Map<string, string>();
  let allowedIds: Set<string> | null = null;

  const ensureMapped = async () => {
    if (allowedIds) return;
    const all = await inner.listProjects();
    const chosen = all.slice(0, MAC2_RENAMES.length);
    allowedIds = new Set(chosen.map((p) => p.id));
    chosen.forEach((p, idx) => {
      renamed.set(p.id, MAC2_RENAMES[idx] ?? p.name);
    });
  };

  const mapProjectName = <T extends ProjectSummary>(p: T): T => {
    const name = renamed.get(p.id);
    return name ? { ...p, name } : p;
  };

  const mapEvent = (ev: BridgeEvent): BridgeEvent => {
    if (ev.type === "project.updated") {
      return { ...ev, project: mapProjectName(ev.project) };
    }
    return ev;
  };

  const overrides: Partial<Bridge> = {
    async listProjects() {
      await ensureMapped();
      const all = await inner.listProjects();
      return all.filter((p) => allowedIds?.has(p.id)).map(mapProjectName);
    },
    async getProject(projectId): Promise<Project> {
      await ensureMapped();
      return mapProjectName(await inner.getProject(projectId));
    },
    async updateProject(projectId, patch): Promise<Project> {
      if (patch.name) renamed.set(projectId, patch.name);
      return mapProjectName(await inner.updateProject(projectId, patch));
    },
    async listAllSessions(params) {
      await ensureMapped();
      const all = await inner.listAllSessions(params);
      return all
        .filter((s) => allowedIds?.has(s.project_id))
        .map((s) => ({
          ...s,
          project_name: renamed.get(s.project_id) ?? s.project_name,
        }));
    },
    async searchRequests(query, limit) {
      await ensureMapped();
      const hits = await (inner.searchRequests?.(query, limit) ?? Promise.resolve([]));
      return hits
        .filter((h) => allowedIds?.has(h.project_id))
        .map((h) => ({
          ...h,
          project_name: renamed.get(h.project_id) ?? h.project_name,
        }));
    },
    subscribe(projectId: string, handlers: SubscribeHandlers) {
      return inner.subscribe(projectId, {
        onEvent: (ev) => handlers.onEvent(mapEvent(ev)),
        ...(handlers.onOpen ? { onOpen: handlers.onOpen } : {}),
        ...(handlers.onError ? { onError: handlers.onError } : {}),
      });
    },
  };

  return new Proxy(inner, {
    get(target, prop, receiver) {
      if (Object.prototype.hasOwnProperty.call(overrides, prop)) {
        const fn = overrides[prop as keyof Bridge];
        if (fn !== undefined) return fn;
      }
      const val = Reflect.get(target, prop, receiver) as unknown;
      return typeof val === "function" ? (val as (...args: unknown[]) => unknown).bind(target) : val;
    },
  });
}

export async function createDemoComputerBridge(hostId: string): Promise<Bridge> {
  const { createDemoBridge } = await import("@octo/ui/demo");
  const inner = createDemoBridge({ seed: "full" });
  return hostId === "demo_mac_2" ? wrapMac2DemoBridge(inner) : inner;
}
