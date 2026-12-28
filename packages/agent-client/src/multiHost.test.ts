import assert from "node:assert/strict";
import test from "node:test";
import { BridgeError, type Bridge, type SubscribeHandlers } from "./client";
import { createMultiHostBridge, decodeHostProjectId, disambiguateHostNames, encodeHostProjectId, hostIdOfProject } from "./multiHost";
import { sessionBridge } from "./sessionBridge";
import type { Agent, BridgeEvent, Plugin, Project, ProjectSummary, RequestHit, UsageReport } from "./types";
import type { GlobalSession } from "./typesSessions";

function stubProject(id: string, name: string): ProjectSummary {
  return {
    id,
    name,
    description: "",
    status: "idle",
    folder_count: 1,
    agent_count: 1,
    created_at: "2026-12-16T00:00:00Z",
    updated_at: "2026-12-16T01:00:00Z",
  };
}

function stubSession(id: string, projectId: string, projectName: string, lastActivityAt: string): GlobalSession {
  return {
    id,
    kind: "main",
    title: `${projectName} session`,
    state: "idle",
    model: "claude-sonnet-5-5",
    started_at: "2026-12-16T00:00:00Z",
    last_activity_at: lastActivityAt,
    exchanges: 2,
    children: 0,
    current: true,
    archived: false,
    can_message: true,
    project_id: projectId,
    project_name: projectName,
  };
}

function makeFakeBridge(opts: {
  label: string;
  projects?: ProjectSummary[];
  sessions?: GlobalSession[];
  failHealth?: boolean;
  failProjects?: boolean;
  failSessions?: boolean;
  plugins?: Plugin[];
  hits?: RequestHit[];
}) {
  const calls: string[] = [];
  const subs = new Map<string, SubscribeHandlers>();
  let unsubCount = 0;

  const bridge = {
    async health() {
      calls.push("health");
      if (opts.failHealth) throw new Error(`${opts.label} offline`);
      return { ok: true, version: opts.label };
    },
    clockOffset() {
      return opts.label === "m1" ? 10 : 20;
    },
    async getConfig() {
      return { default_models: { orchestrator: "claude-sonnet-5-5", fast: "f", balanced: "b", deep: "d" }, default_max_depth: 3 };
    },
    async listProjects() {
      calls.push("listProjects");
      if (opts.failProjects) throw new Error(`${opts.label} projects failed`);
      return opts.projects ?? [];
    },
    async createProject(input: { name: string }) {
      calls.push(`createProject:${input.name}`);
      return {
        ...stubProject("prj_new", input.name),
        instructions: "",
        folders: [],
        models: { orchestrator: "claude-sonnet-5-5", fast: "f", balanced: "b", deep: "d" },
        max_depth: 3,
        orchestrator_agent_id: "ag_root",
      } as Project;
    },
    async getProject(pid: string) {
      calls.push(`getProject:${pid}`);
      return {
        ...stubProject(pid, `${opts.label}:${pid}`),
        instructions: "",
        folders: [],
        models: { orchestrator: "claude-sonnet-5-5", fast: "f", balanced: "b", deep: "d" },
        max_depth: 3,
        orchestrator_agent_id: "ag_root",
      } as Project;
    },
    async updateProject(pid: string, patch: { name?: string }) {
      calls.push(`updateProject:${pid}`);
      return {
        ...stubProject(pid, patch.name ?? pid),
        instructions: "",
        folders: [],
        models: { orchestrator: "claude-sonnet-5-5", fast: "f", balanced: "b", deep: "d" },
        max_depth: 3,
        orchestrator_agent_id: "ag_root",
      } as Project;
    },
    async listAgents(pid: string): Promise<Agent[]> {
      calls.push(`listAgents:${pid}`);
      return [
        {
          id: "ag_1",
          project_id: pid,
          parent_id: null,
          depth: 0,
          role: "orchestrator",
          title: "Main",
          task: "",
          model: "claude-sonnet-5-5",
          tier: null,
          status: "idle",
          result: null,
          error: null,
          spawn_tool_use_id: null,
          input_tokens: 0,
          output_tokens: 0,
          created_at: "2026-12-16T00:00:00Z",
          started_at: null,
          finished_at: null,
        },
      ];
    },
    async getAgent(pid: string, aid: string): Promise<Agent> {
      calls.push(`getAgent:${pid}:${aid}`);
      const list = await bridge.listAgents(pid);
      const first = list[0];
      if (!first) throw new Error("missing");
      return { ...first, id: aid };
    },
    async listAllSessions() {
      calls.push("listAllSessions");
      if (opts.failSessions) throw new Error(`${opts.label} sessions failed`);
      return opts.sessions ?? [];
    },
    async readFile(pid: string, folder: string, filePath: string) {
      calls.push(`readFile:${pid}:${folder}:${filePath}`);
      return { folder, path: filePath, size: 3, mtime: "1", content: opts.label };
    },
    async sendSessionMessage(pid: string, sid: string, text: string) {
      calls.push(`sendSessionMessage:${pid}:${sid}:${text}`);
      return { message: { id: 1, agent_id: "ag_1", role: "user" as const, content: [{ type: "text" as const, text }], created_at: "1" } };
    },
    async listPlugins() {
      return opts.plugins ?? [];
    },
    async searchRequests() {
      return opts.hits ?? [];
    },
    async getUsage(params?: { project?: string; group?: string }): Promise<UsageReport> {
      calls.push(`getUsage:${params?.project ?? ""}:${params?.group ?? ""}`);
      return {
        from: "2026-12-01",
        to: "2026-12-17",
        group: (params?.group as UsageReport["group"] | undefined) ?? "project",
        buckets: [
          {
            key: params?.project ?? "p1",
            label: "P1",
            input_tokens: 10,
            output_tokens: 5,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            requests: 1,
            cost_usd: 0.01,
            cost_estimated: false,
          },
        ],
        total: {
          key: "total",
          label: "Total",
          input_tokens: 10,
          output_tokens: 5,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          requests: 1,
          cost_usd: 0.01,
          cost_estimated: false,
        },
      };
    },
    subscribe(pid: string, handlers: SubscribeHandlers) {
      subs.set(pid, handlers);
      return () => {
        unsubCount += 1;
        subs.delete(pid);
      };
    },
  } as unknown as Bridge;

  return {
    bridge,
    calls,
    subs,
    getUnsubCount: () => unsubCount,
    emit(pid: string, ev: BridgeEvent) {
      subs.get(pid)?.onEvent(ev);
    },
  };
}

test("encodeHostProjectId and decodeHostProjectId are bijective even with ~ and % in hostId", () => {
  const cases = [
    ["host_abc", "prj_1"],
    ["host~1%25", "prj~2~3%"],
    ["mac:office/1", "a/b/c"],
    ["%7E~%%~", "p"],
  ] as const;

  for (const [hostId, projectId] of cases) {
    const encoded = encodeHostProjectId(hostId, projectId);
    assert.equal(encoded.includes("\u0000"), false);
    assert.deepEqual(decodeHostProjectId(encoded), { hostId, projectId });
    assert.equal(hostIdOfProject(encoded), hostId);
  }

  assert.equal(decodeHostProjectId("prj_plain"), null);
  assert.equal(decodeHostProjectId("h~missing"), null);
  assert.equal(hostIdOfProject("prj_plain"), null);
});

test("disambiguateHostNames numbers duplicates case-insensitively and honors nicknames", () => {
  const names = disambiguateHostNames([
    { hostId: "h1", name: "Mac" },
    { hostId: "h2", name: "mac" },
    { hostId: "h3", name: "Mac" },
    { hostId: "h4", name: "MacBook Pro", nickname: "Work Mac" },
    { hostId: "h5", name: "MacBook Pro", nickname: "Mac" },
    { hostId: "h6", name: "   " },
  ]);

  assert.equal(names.get("h1"), "Mac");
  assert.equal(names.get("h2"), "mac 2");
  assert.equal(names.get("h3"), "Mac 3");
  assert.equal(names.get("h4"), "Work Mac");
  assert.equal(names.get("h5"), "Mac 4");
  assert.equal(names.get("h6"), "Computer");
});

test("createMultiHostBridge aggregates projects/sessions, routes project calls, and isolates streams", async () => {
  const m1 = makeFakeBridge({
    label: "m1",
    projects: [stubProject("p1", "Frontend"), stubProject("p2", "Docs")],
    sessions: [stubSession("s1", "p1", "Frontend", "2026-12-16T02:00:00Z")],
    hits: [{ project_id: "p1", project_name: "Frontend", message_id: 1, snippet: "hello", date: "2026-12-16T02:00:00Z" }],
    plugins: [
      {
        name: "core",
        version: "1",
        description: "",
        language_servers: [{ id: "ts", label: "TS", languages: ["ts"], available: true }],
        agents: [{ id: "claude", label: "Claude", available: true }],
        tool_servers: [],
        errors: [],
      },
    ],
  });
  const m2 = makeFakeBridge({
    label: "m2",
    projects: [stubProject("p1", "Backend")], // colliding raw projectId `p1`!
    sessions: [stubSession("s1", "p1", "Backend", "2026-12-16T03:00:00Z")], // colliding raw sessionId `s1`!
    hits: [{ project_id: "p1", project_name: "Backend", message_id: 2, snippet: "world", date: "2026-12-16T03:00:00Z" }],
    plugins: [
      {
        name: "core",
        version: "1",
        description: "",
        language_servers: [{ id: "go", label: "Go", languages: ["go"], available: true }],
        agents: [{ id: "codex", label: "Codex", available: true }],
        tool_servers: [],
        errors: [],
      },
    ],
  });

  const healthUpdates: [string, boolean][] = [];
  const ctrl = createMultiHostBridge({
    initialHosts: [{ hostId: "h1", name: "Mac", bridge: m1.bridge }],
    onHostHealth: (hostId, ok) => healthUpdates.push([hostId, ok]),
  });

  // Subscribe to h1:p1 before adding h2
  const m1Events: BridgeEvent[] = [];
  let m1Errors = 0;
  const unsub1 = ctrl.bridge.subscribe(encodeHostProjectId("h1", "p1"), {
    onEvent: (ev) => m1Events.push(ev),
    onError: () => {
      m1Errors += 1;
    },
  });

  // Adding h2 dynamically does NOT disturb h1's active subscription
  ctrl.setHosts([
    { hostId: "h1", name: "Mac", bridge: m1.bridge },
    { hostId: "h2", name: "Mac 2", bridge: m2.bridge },
  ]);
  assert.equal(m1.getUnsubCount(), 0);
  assert.equal(m1Errors, 0);

  const projects = await ctrl.bridge.listProjects();
  assert.deepEqual(
    projects.map((p) => [p.id, p.name]),
    [
      [encodeHostProjectId("h1", "p1"), "Frontend"],
      [encodeHostProjectId("h1", "p2"), "Docs"],
      [encodeHostProjectId("h2", "p1"), "Backend"],
    ],
  );

  const sessions = await ctrl.bridge.listAllSessions();
  assert.deepEqual(
    sessions.map((s) => [s.project_id, s.project_name]),
    [
      [encodeHostProjectId("h2", "p1"), "Backend"],
      [encodeHostProjectId("h1", "p1"), "Frontend"],
    ],
  );

  // Scoped project reads route to the right computer with raw project IDs
  const h2Proj = await ctrl.bridge.getProject(encodeHostProjectId("h2", "p1"));
  assert.equal(h2Proj.id, encodeHostProjectId("h2", "p1"));
  assert.equal(h2Proj.name, "m2:p1");
  assert.ok(m2.calls.includes("getProject:p1"));
  assert.equal(m1.calls.includes("getProject:p1"), false);

  const h2File = await ctrl.bridge.readFile(encodeHostProjectId("h2", "p1"), "root", "README.md");
  assert.equal(h2File.content, "m2");

  await ctrl.bridge.sendSessionMessage(encodeHostProjectId("h2", "p1"), "s1", "ping");
  assert.ok(m2.calls.includes("sendSessionMessage:p1:s1:ping"));

  const agents = await ctrl.bridge.listAgents(encodeHostProjectId("h2", "p1"));
  assert.equal(agents[0]?.project_id, encodeHostProjectId("h2", "p1"));

  const usage = await ctrl.bridge.getUsage({ project: encodeHostProjectId("h2", "p1"), group: "project" });
  assert.equal(usage.buckets[0]?.key, encodeHostProjectId("h2", "p1"));
  assert.ok(m2.calls.includes("getUsage:p1:project"));

  const hits = await ctrl.bridge.searchRequests?.("hello");
  assert.deepEqual(
    hits?.map((h) => [h.project_id, h.snippet]),
    [
      [encodeHostProjectId("h2", "p1"), "world"],
      [encodeHostProjectId("h1", "p1"), "hello"],
    ],
  );

  const plugins = await ctrl.bridge.listPlugins();
  assert.deepEqual(
    plugins[0]?.agents.map((a) => a.id),
    ["claude", "codex"],
  );

  // SSE event project IDs are rewritten back to scoped IDs
  m1.emit("p1", { type: "project.updated", seq: 1, project: await m1.bridge.getProject("p1") });
  assert.equal(m1Events[0]?.type === "project.updated" ? m1Events[0].project.id : null, encodeHostProjectId("h1", "p1"));

  // Subscribe to h2, then disconnect h2 -> only h2's stream disconnects, h1 stays intact
  let m2Errors = 0;
  ctrl.bridge.subscribe(encodeHostProjectId("h2", "p1"), {
    onEvent: () => undefined,
    onError: () => {
      m2Errors += 1;
    },
  });
  ctrl.setHosts([{ hostId: "h1", name: "Mac", bridge: m1.bridge }]);
  assert.equal(m2.getUnsubCount(), 1);
  assert.equal(m2Errors, 1);
  assert.equal(m1.getUnsubCount(), 0);
  assert.equal(m1Errors, 0);

  await assert.rejects(ctrl.bridge.getProject(encodeHostProjectId("h2", "p1")), (e: unknown) => {
    return e instanceof BridgeError && e.code === "host_disconnected";
  });

  // Health succeeds as long as one host is online and reports per-host health
  ctrl.setHosts([
    { hostId: "h1", name: "Mac", bridge: m1.bridge },
    { hostId: "h2", name: "Mac 2", bridge: makeFakeBridge({ label: "m2", failHealth: true }).bridge },
  ]);
  const h = await ctrl.bridge.health();
  assert.equal(h.version, "m1");
  assert.deepEqual(healthUpdates, [
    ["h1", true],
    ["h2", false],
  ]);

  unsub1();
  ctrl.dispose();
});

test("createMultiHostBridge tolerates one host failing listProjects/listAllSessions when another succeeds", async () => {
  const m1 = makeFakeBridge({ label: "m1", projects: [stubProject("p1", "Ok")], sessions: [stubSession("s1", "p1", "Ok", "2026-12-16T01:00:00Z")] });
  const m2 = makeFakeBridge({ label: "m2", failProjects: true, failSessions: true });
  const ctrl = createMultiHostBridge({
    initialHosts: [
      { hostId: "h1", name: "Mac", bridge: m1.bridge },
      { hostId: "h2", name: "Mac 2", bridge: m2.bridge },
    ],
  });

  const projects = await ctrl.bridge.listProjects();
  assert.equal(projects.length, 1);
  assert.equal(projects[0]?.id, encodeHostProjectId("h1", "p1"));

  const sessions = await ctrl.bridge.listAllSessions();
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0]?.project_id, encodeHostProjectId("h1", "p1"));
});

test("MultiHostController.getHosts and subscribeHosts emit on setHosts/dispose with stable snapshots", () => {
  const m1 = makeFakeBridge({ label: "m1" });
  const m2 = makeFakeBridge({ label: "m2" });
  const ctrl = createMultiHostBridge({
    initialHosts: [{ hostId: "h1", name: "Mac", bridge: m1.bridge }],
  });

  const snap1 = ctrl.getHosts();
  assert.equal(snap1, ctrl.getHosts());
  assert.equal(snap1.length, 1);
  assert.equal(snap1[0]?.hostId, "h1");

  let notifications = 0;
  const unsubscribe = ctrl.subscribeHosts(() => {
    notifications += 1;
  });

  ctrl.setHosts([
    { hostId: "h1", name: "Mac", bridge: m1.bridge },
    { hostId: "h2", name: "Mac 2", bridge: m2.bridge },
  ]);
  const snap2 = ctrl.getHosts();
  assert.equal(notifications, 1);
  assert.notEqual(snap2, snap1);
  assert.equal(snap2, ctrl.getHosts());
  assert.equal(snap2.map((e) => e.hostId).join(","), "h1,h2");

  unsubscribe();
  ctrl.setHosts([{ hostId: "h1", name: "Mac", bridge: m1.bridge }]);
  assert.equal(notifications, 1);
  assert.equal(ctrl.getHosts().length, 1);

  let disposeNotifications = 0;
  ctrl.subscribeHosts(() => {
    disposeNotifications += 1;
  });
  ctrl.dispose();
  assert.equal(disposeNotifications, 1);
  assert.equal(ctrl.getHosts().length, 0);
});

test("proxied Bridge methods reject async Promises instead of throwing synchronously on disconnected hosts", async () => {
  const m1 = makeFakeBridge({ label: "m1" });
  const m1WithExtras = {
    ...m1.bridge,
    listChanges: () => Promise.resolve({ files: [], total_added: 0, total_removed: 0 }),
    exportConversationUrl(projectId: string) {
      return `http://h1/projects/${projectId}/export`;
    },
  };
  const m2 = makeFakeBridge({ label: "m2" });
  const ctrl = createMultiHostBridge({
    initialHosts: [
      { hostId: "h1", name: "Mac", bridge: m1WithExtras as unknown as typeof m1.bridge },
      { hostId: "h2", name: "Mac 2", bridge: m2.bridge },
    ],
  });

  // Disconnect h2 while h1 stays online
  ctrl.setHosts([{ hostId: "h1", name: "Mac", bridge: m1WithExtras as unknown as typeof m1.bridge }]);
  const disconnectedPid = encodeHostProjectId("h2", "p1");

  // Synchronous call must return a Promise (not throw synchronously) and reject cleanly
  const promise = ctrl.bridge.listChanges?.(disconnectedPid);
  assert.ok(promise instanceof Promise);
  await assert.rejects(promise, (err: unknown) => err instanceof BridgeError && err.code === "host_disconnected");

  // Sync *Url helper returns "" safely instead of throwing synchronously
  const url = ctrl.bridge.exportConversationUrl?.(disconnectedPid);
  assert.equal(url, "");

  ctrl.dispose();
});

test("a session scope of the federated bridge keeps the forwarded project methods", async () => {
  const m1 = makeFakeBridge({ label: "m1" });
  const seen: string[] = [];
  const getChange = (id: string) => Promise.resolve(seen.push(id));
  const ctrl = createMultiHostBridge({ initialHosts: [{ hostId: "h1", name: "Mac", bridge: { ...m1.bridge, getChange } as unknown as typeof m1.bridge }] });
  assert.equal("getChange" in ctrl.bridge, true);
  const scoped = sessionBridge(ctrl.bridge, "s1");
  await scoped.getChange?.(encodeHostProjectId("h1", "p1"), 1);
  assert.deepEqual(seen, ["p1"]);
  ctrl.dispose();
});
