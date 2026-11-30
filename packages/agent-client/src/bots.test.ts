import assert from "node:assert/strict";
import test from "node:test";
import {
  applyBotEvent,
  EMPTY_BOTS_STATE,
  type Bot,
  type BotComputerStatus,
  type BotEvent,
  type BotHandoff,
  type BotLibraryItem,
  type BotRoutine,
  type BotRoutineRun,
  type BotsSettings,
  type BotsState,
} from "./bots";
import { BOT_EVENT_TYPES } from "./botsClient";
import { BridgeError, createHttpBridge, type EventSourceLike, type FetchLike } from "./client";

const sleep = (ms: number) =>
  new Promise<void>((r) => {
    const fn = (globalThis as { setTimeout?: (cb: () => void, delay: number) => unknown }).setTimeout;
    if (fn) fn(r, ms);
    else r();
  });

function makeBot(id: string, extra: Partial<Bot> = {}): Bot {
  return {
    id,
    slug: id,
    name: id,
    role: "spoke",
    charter: "Helper",
    avatar_icon: "bot",
    avatar_color: "violet",
    pinned: false,
    hidden: false,
    enabled: true,
    model: "",
    access_mode: "supervised",
    unattended_policy: "draft_only",
    session_id: `ses_${id}`,
    host_project_id: "__bots__",
    linked_projects: [],
    state: "idle",
    pending_approvals: 0,
    pending_inputs: 0,
    needs_you: false,
    routine_count: 0,
    active_routine_count: 0,
    library_count: 0,
    created_at: "2026-11-30T08:00:00Z",
    updated_at: "2026-11-30T08:00:00Z",
    ...extra,
  };
}

function makeRoutine(id: string, botId: string, extra: Partial<BotRoutine> = {}): BotRoutine {
  return {
    id,
    bot_id: botId,
    name: "Routine",
    instruction: "Check status",
    trigger_kind: "cron",
    cron_expr: "0 9 * * 1-5",
    timezone: "UTC",
    schedule_summary: "Weekdays around 9:00 AM",
    has_webhook_secret: false,
    notify_on: "changes_only",
    enabled: true,
    created_at: "2026-11-30T08:00:00Z",
    updated_at: "2026-11-30T08:00:00Z",
    ...extra,
  };
}

function makeRun(id: string, routineId: string, botId: string, extra: Partial<BotRoutineRun> = {}): BotRoutineRun {
  return {
    id,
    routine_id: routineId,
    bot_id: botId,
    trigger_source: "schedule",
    status: "succeeded",
    started_at: "2026-11-30T09:00:00Z",
    ...extra,
  };
}

function makeHandoff(id: string, fromBotId: string, toBotId: string, extra: Partial<BotHandoff> = {}): BotHandoff {
  return {
    id,
    from_bot_id: fromBotId,
    to_bot_id: toBotId,
    title: "QA pass",
    brief: "Verify PR #61",
    artifact_paths: [],
    status: "pending",
    created_at: "2026-11-30T09:00:00Z",
    updated_at: "2026-11-30T09:00:00Z",
    ...extra,
  };
}

function makeLibraryItem(id: string, botId: string, extra: Partial<BotLibraryItem> = {}): BotLibraryItem {
  return {
    id,
    bot_id: botId,
    kind: "file",
    title: "QA_PASS6.md",
    path_or_url: "bots/octo/QA_PASS6.md",
    size_bytes: 1200,
    pinned: false,
    created_at: "2026-11-30T09:00:00Z",
    ...extra,
  };
}

test("applyBotEvent handles bot.updated, hub promotion, and bot.deleted cleanup", () => {
  let state: BotsState = EMPTY_BOTS_STATE;
  const hub = makeBot("bot_hub", { role: "hub", name: "Hub" });
  const spoke = makeBot("bot_octo", { role: "spoke", name: "Octo" });
  state = applyBotEvent(state, { type: "bot.updated", seq: 1, bot: hub });
  state = applyBotEvent(state, { type: "bot.updated", seq: 2, bot: spoke });
  assert.equal(state.bots.length, 2);

  // Promoting bot_octo to hub demotes bot_hub to spoke.
  state = applyBotEvent(state, { type: "bot.updated", seq: 3, bot: { ...spoke, role: "hub", name: "Octo Hub" } });
  assert.equal(state.bots.find((b) => b.id === "bot_hub")?.role, "spoke");
  assert.equal(state.bots.find((b) => b.id === "bot_octo")?.role, "hub");
  assert.equal(state.bots.find((b) => b.id === "bot_octo")?.name, "Octo Hub");

  // Seed associated per-bot maps and verify bot.deleted clears all of them.
  state = applyBotEvent(state, { type: "routine.updated", seq: 4, routine: makeRoutine("rtn_1", "bot_octo") });
  state = applyBotEvent(state, { type: "handoff.updated", seq: 5, handoff: makeHandoff("hnd_1", "bot_hub", "bot_octo") });
  state = applyBotEvent(state, { type: "library.updated", seq: 6, item: makeLibraryItem("lib_1", "bot_octo") });
  assert.equal(state.routinesByBot.bot_octo?.length, 1);
  assert.equal(state.handoffsByBot.bot_octo?.length, 1);
  assert.equal(state.libraryByBot.bot_octo?.length, 1);

  state = applyBotEvent(state, { type: "bot.deleted", seq: 7, bot_id: "bot_octo" });
  assert.deepEqual(
    state.bots.map((b) => b.id),
    ["bot_hub"],
  );
  assert.equal("bot_octo" in state.routinesByBot, false);
  assert.equal("bot_octo" in state.handoffsByBot, false);
  assert.equal("bot_octo" in state.libraryByBot, false);
  // The other bot's handoff record stays intact.
  assert.equal(state.handoffsByBot.bot_hub?.length, 1);
});

test("applyBotEvent handles routine.updated, routine.run 20-run cap, handoff, library, computer, and settings", () => {
  let state: BotsState = EMPTY_BOTS_STATE;

  // routine.updated insert, update, delete
  const r1 = makeRoutine("rtn_1", "bot_a", { enabled: true });
  state = applyBotEvent(state, { type: "routine.updated", seq: 1, routine: r1 });
  state = applyBotEvent(state, { type: "routine.updated", seq: 2, routine: { ...r1, enabled: false } });
  assert.equal(state.routinesByBot.bot_a?.length, 1);
  assert.equal(state.routinesByBot.bot_a?.[0]?.enabled, false);
  state = applyBotEvent(state, { type: "routine.updated", seq: 3, bot_id: "bot_a", routine_id: "rtn_1", deleted: true });
  assert.deepEqual(state.routinesByBot.bot_a, []);

  // routine.run prepends newest, updates existing in place, and caps at 20
  for (let i = 1; i <= 25; i++) {
    state = applyBotEvent(state, { type: "routine.run", seq: 10 + i, run: makeRun(`run_${i}`, "rtn_cap", "bot_a", { status: "running" }) });
  }
  const runs = state.runsByRoutine.rtn_cap ?? [];
  assert.equal(runs.length, 20);
  assert.equal(runs[0]?.id, "run_25");
  assert.equal(runs[19]?.id, "run_6");

  // Updating an existing run keeps length and position
  state = applyBotEvent(state, { type: "routine.run", seq: 40, run: makeRun("run_25", "rtn_cap", "bot_a", { status: "succeeded", summary: "ok" }) });
  assert.equal(state.runsByRoutine.rtn_cap?.length, 20);
  assert.equal(state.runsByRoutine.rtn_cap?.[0]?.status, "succeeded");
  assert.equal(state.runsByRoutine.rtn_cap?.[0]?.summary, "ok");

  // handoff.updated indexes under both sender and receiver (and once for self-handoff)
  const h = makeHandoff("hnd_1", "bot_a", "bot_b");
  state = applyBotEvent(state, { type: "handoff.updated", seq: 41, handoff: h });
  assert.equal(state.handoffsByBot.bot_a?.[0]?.status, "pending");
  assert.equal(state.handoffsByBot.bot_b?.[0]?.status, "pending");
  state = applyBotEvent(state, { type: "handoff.updated", seq: 42, handoff: { ...h, status: "completed", result_summary: "done" } });
  assert.equal(state.handoffsByBot.bot_a?.length, 1);
  assert.equal(state.handoffsByBot.bot_b?.[0]?.result_summary, "done");
  state = applyBotEvent(state, { type: "handoff.updated", seq: 43, handoff: makeHandoff("hnd_self", "bot_a", "bot_a") });
  assert.equal(state.handoffsByBot.bot_a?.length, 2);

  // library.updated prepend, update, delete
  const l1 = makeLibraryItem("lib_1", "bot_a", { pinned: false });
  const l2 = makeLibraryItem("lib_2", "bot_a", { pinned: false, title: "second.md" });
  state = applyBotEvent(state, { type: "library.updated", seq: 44, item: l1 });
  state = applyBotEvent(state, { type: "library.updated", seq: 45, item: l2 });
  assert.deepEqual(
    state.libraryByBot.bot_a?.map((i) => i.id),
    ["lib_2", "lib_1"],
  );
  state = applyBotEvent(state, { type: "library.updated", seq: 46, item: { ...l1, pinned: true } });
  assert.equal(state.libraryByBot.bot_a?.find((i) => i.id === "lib_1")?.pinned, true);
  state = applyBotEvent(state, { type: "library.updated", seq: 47, bot_id: "bot_a", item_id: "lib_2", deleted: true });
  assert.deepEqual(
    state.libraryByBot.bot_a?.map((i) => i.id),
    ["lib_1"],
  );

  // computer.status & settings.updated
  const computer: BotComputerStatus = {
    backend_kind: "local_workspace",
    state: "active",
    workspace_path: "/tmp/bots",
    host_project_id: "__bots__",
    active_bots: ["bot_a"],
    active_procs: 1,
    disk_used_bytes: 4096,
  };
  const settings: BotsSettings = {
    enabled: true,
    hub_bot_id: "bot_a",
    delegation_enabled: true,
    max_concurrent: 4,
    timezone: "UTC",
    default_unattended_policy: "draft_only",
    hourly_routine_limit: 200,
    per_routine_hourly_limit: 60,
  };
  state = applyBotEvent(state, { type: "computer.status", seq: 48, computer });
  state = applyBotEvent(state, { type: "settings.updated", seq: 49, settings });
  assert.deepEqual(state.computer, computer);
  assert.deepEqual(state.settings, settings);
});

type Call = { url: string; method: string | undefined; body: string | undefined; auth: string | undefined };

function bridgeWith(status: number, body: string, token = "sec_tok") {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, method: init?.method, body: init?.body, auth: init?.headers?.Authorization });
    return { ok: status >= 200 && status < 300, status, text: async () => body };
  };
  const bridge = createHttpBridge({ baseUrl: "http://h:1/", token, fetch });
  return { bridge, calls };
}

test("createBotsApi routes, query encoding, bodies, and envelope unwrapping", async () => {
  const cases: {
    run: (b: ReturnType<typeof createHttpBridge>["bots"]) => Promise<unknown>;
    reply: string;
    status?: number;
    method: string;
    path: string;
    body?: unknown;
    result?: unknown;
  }[] = [
    {
      run: (api) => api.list(),
      reply: '{"bots":[{"id":"b1"}],"settings":{"enabled":true},"computer":{"state":"idle"},"templates":[{"id":"t1"}],"host_project_id":"__bots__"}',
      method: "GET",
      path: "/v1/bots",
      result: { bots: [{ id: "b1" }], settings: { enabled: true }, computer: { state: "idle" }, templates: [{ id: "t1" }], host_project_id: "__bots__" },
    },
    {
      run: (api) => api.bootstrap(),
      reply: '{"bots":[{"id":"b1"}],"settings":{"enabled":true},"computer":{"state":"idle"},"host_project_id":"__bots__"}',
      method: "POST",
      path: "/v1/bots/bootstrap",
      result: { bots: [{ id: "b1" }], settings: { enabled: true }, computer: { state: "idle" }, templates: [], host_project_id: "__bots__" },
    },
    {
      run: (api) => api.updateSettings({ max_concurrent: 6 }),
      reply: '{"settings":{"enabled":true,"max_concurrent":6}}',
      method: "PATCH",
      path: "/v1/bots/settings",
      body: { max_concurrent: 6 },
      result: { enabled: true, max_concurrent: 6 },
    },
    {
      run: (api) => api.create({ name: "Octo Bot", role: "spoke" }),
      reply: '{"bot":{"id":"b2","name":"Octo Bot"}}',
      status: 201,
      method: "POST",
      path: "/v1/bots",
      body: { name: "Octo Bot", role: "spoke" },
      result: { id: "b2", name: "Octo Bot" },
    },
    {
      run: (api) => api.get("bot/1"),
      reply: '{"bot":{"id":"bot/1"},"routines":[],"handoffs":[],"library_recent":[]}',
      method: "GET",
      path: "/v1/bots/bot%2F1",
      result: { bot: { id: "bot/1" }, routines: [], handoffs: [], library_recent: [] },
    },
    {
      run: (api) => api.update("b1", { pinned: true }),
      reply: '{"bot":{"id":"b1","pinned":true}}',
      method: "PATCH",
      path: "/v1/bots/b1",
      body: { pinned: true },
      result: { id: "b1", pinned: true },
    },
    {
      run: (api) => api.delete("b1"),
      reply: "",
      status: 204,
      method: "DELETE",
      path: "/v1/bots/b1",
      result: undefined,
    },
    {
      run: (api) => api.getThread("b1"),
      reply:
        '{"bot":{"id":"b1"},"host_project_id":"__bots__","session_id":"s1","messages":[],"compactions":[],"handoffs":[],"routine_runs":[],"approvals":[],"inputs":[]}',
      method: "GET",
      path: "/v1/bots/b1/thread",
      result: {
        bot: { id: "b1" },
        host_project_id: "__bots__",
        session_id: "s1",
        messages: [],
        compactions: [],
        handoffs: [],
        routine_runs: [],
        approvals: [],
        inputs: [],
      },
    },
    {
      run: (api) => api.sendMessage("b1", "check PR #61", { mode: "agent", attachments: ["att_1"] }),
      reply: '{"message":{"id":42}}',
      status: 202,
      method: "POST",
      path: "/v1/bots/b1/messages",
      body: { text: "check PR #61", mode: "agent", attachments: ["att_1"] },
      result: { message: { id: 42 } },
    },
    {
      run: (api) => api.sendMessage("b1", "ping"),
      reply: '{"queued":{"id":"q1"},"waiting_for":"turn"}',
      status: 202,
      method: "POST",
      path: "/v1/bots/b1/messages",
      body: { text: "ping" },
      result: { queued: { id: "q1" }, waiting_for: "turn" },
    },
    {
      run: (api) => api.stop("b1"),
      reply: '{"bot":{"id":"b1","state":"stopped"}}',
      method: "POST",
      path: "/v1/bots/b1/stop",
      result: { id: "b1", state: "stopped" },
    },
    {
      run: (api) => api.listRoutines("b1"),
      reply: '{"routines":[{"id":"r1"}]}',
      method: "GET",
      path: "/v1/bots/b1/routines",
      result: [{ id: "r1" }],
    },
    {
      run: (api) => api.createRoutine("b1", { name: "Hook", instruction: "Run", trigger_kind: "webhook" }),
      reply: '{"routine":{"id":"r1"},"webhook_secret":"whsec_123"}',
      status: 201,
      method: "POST",
      path: "/v1/bots/b1/routines",
      body: { name: "Hook", instruction: "Run", trigger_kind: "webhook" },
      result: { routine: { id: "r1" }, webhook_secret: "whsec_123" },
    },
    {
      run: (api) => api.updateRoutine("b1", "r/1", { enabled: false }),
      reply: '{"routine":{"id":"r/1","enabled":false}}',
      method: "PATCH",
      path: "/v1/bots/b1/routines/r%2F1",
      body: { enabled: false },
      result: { id: "r/1", enabled: false },
    },
    {
      run: (api) => api.deleteRoutine("b1", "r1"),
      reply: "",
      status: 204,
      method: "DELETE",
      path: "/v1/bots/b1/routines/r1",
      result: undefined,
    },
    {
      run: (api) => api.testRoutine("b1", "r1"),
      reply: '{"run":{"id":"run_1","status":"running"}}',
      status: 202,
      method: "POST",
      path: "/v1/bots/b1/routines/r1/test",
      result: { id: "run_1", status: "running" },
    },
    {
      run: (api) => api.rotateRoutineWebhook("b1", "r1"),
      reply: '{"routine":{"id":"r1","has_webhook_secret":true},"webhook_secret":"whsec_new"}',
      method: "POST",
      path: "/v1/bots/b1/routines/r1/rotate-webhook",
      result: { routine: { id: "r1", has_webhook_secret: true }, webhook_secret: "whsec_new" },
    },
    {
      run: (api) => api.listRoutineRuns("b1", "r1"),
      reply: '{"runs":[{"id":"run_1"}]}',
      method: "GET",
      path: "/v1/bots/b1/routines/r1/runs",
      result: [{ id: "run_1" }],
    },
    {
      run: (api) => api.listLibrary("b1"),
      reply: '{"items":[{"id":"l1"}]}',
      method: "GET",
      path: "/v1/bots/b1/library",
      result: [{ id: "l1" }],
    },
    {
      run: (api) => api.listLibrary("b1", { kind: "media", pinned: true, q: "pr 61" }),
      reply: '{"items":[{"id":"l2"}]}',
      method: "GET",
      path: "/v1/bots/b1/library?kind=media&pinned=true&q=pr%2061",
      result: [{ id: "l2" }],
    },
    {
      run: (api) => api.createLibraryItem("b1", { kind: "file", title: "QA.md", path_or_url: "bots/b1/QA.md" }),
      reply: '{"item":{"id":"l3"}}',
      status: 201,
      method: "POST",
      path: "/v1/bots/b1/library",
      body: { kind: "file", title: "QA.md", path_or_url: "bots/b1/QA.md" },
      result: { id: "l3" },
    },
    {
      run: (api) => api.updateLibraryItem("b1", "l 3", { pinned: true }),
      reply: '{"item":{"id":"l 3","pinned":true}}',
      method: "PATCH",
      path: "/v1/bots/b1/library/l%203",
      body: { pinned: true },
      result: { id: "l 3", pinned: true },
    },
    {
      run: (api) => api.deleteLibraryItem("b1", "l3"),
      reply: "",
      status: 204,
      method: "DELETE",
      path: "/v1/bots/b1/library/l3",
      result: undefined,
    },
    {
      run: (api) => api.listHandoffs("b1"),
      reply: '{"handoffs":[{"id":"h1"}]}',
      method: "GET",
      path: "/v1/bots/b1/handoffs",
      result: [{ id: "h1" }],
    },
    {
      run: (api) => api.listSkills(),
      reply: '{"skills":[{"id":"s1"}]}',
      method: "GET",
      path: "/v1/bot-skills",
      result: [{ id: "s1" }],
    },
    {
      run: (api) => api.createSkill({ name: "Brief", description: "Daily", instructions_md: "# Brief" }),
      reply: '{"skill":{"id":"s1"}}',
      status: 201,
      method: "POST",
      path: "/v1/bot-skills",
      body: { name: "Brief", description: "Daily", instructions_md: "# Brief" },
      result: { id: "s1" },
    },
    {
      run: (api) => api.updateSkill("s/1", { requires_approval: true }),
      reply: '{"skill":{"id":"s/1","requires_approval":true}}',
      method: "PATCH",
      path: "/v1/bot-skills/s%2F1",
      body: { requires_approval: true },
      result: { id: "s/1", requires_approval: true },
    },
    {
      run: (api) => api.deleteSkill("s1"),
      reply: "",
      status: 204,
      method: "DELETE",
      path: "/v1/bot-skills/s1",
      result: undefined,
    },
    {
      run: (api) => api.getComputer(),
      reply: '{"computer":{"state":"idle"}}',
      method: "GET",
      path: "/v1/bots/computer",
      result: { state: "idle" },
    },
    {
      run: (api) => api.wakeComputer(),
      reply: '{"computer":{"state":"active"}}',
      method: "POST",
      path: "/v1/bots/computer/wake",
      result: { state: "active" },
    },
    {
      run: (api) => api.resetComputerTemp(),
      reply: '{"computer":{"state":"idle","disk_used_bytes":0}}',
      method: "POST",
      path: "/v1/bots/computer/reset-temp",
      result: { state: "idle", disk_used_bytes: 0 },
    },
  ];

  for (const c of cases) {
    const { bridge, calls } = bridgeWith(c.status ?? 200, c.reply);
    const out = await c.run(bridge.bots);
    assert.deepEqual(out, c.result, `${c.method} ${c.path}`);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.method, c.method);
    assert.equal(calls[0]?.url, `http://h:1${c.path}`);
    assert.equal(calls[0]?.auth, "Bearer sec_tok");
    if (c.body !== undefined) {
      assert.deepEqual(JSON.parse(calls[0]?.body ?? "null"), c.body);
    } else {
      assert.equal(calls[0]?.body, undefined);
    }
  }
});

test("createBotsApi surfaces BridgeError on HTTP errors and invalid envelopes", async () => {
  const { bridge: conflict } = bridgeWith(409, '{"error":{"code":"bot_running","message":"Bot has an active turn"}}');
  await assert.rejects(conflict.bots.delete("bot_1"), (err: unknown) => err instanceof BridgeError && err.status === 409 && err.code === "bot_running");

  const { bridge: badOverview } = bridgeWith(200, '{"settings":{}}');
  await assert.rejects(badOverview.bots.list(), (err: unknown) => err instanceof BridgeError && err.code === "invalid_response");

  const { bridge: badRoutine } = bridgeWith(201, '{"webhook_secret":"only"}');
  await assert.rejects(
    badRoutine.bots.createRoutine("b1", { name: "x", instruction: "y", trigger_kind: "cron" }),
    (err: unknown) => err instanceof BridgeError && err.code === "invalid_response",
  );
});

test("bots.subscribe opens /v1/bots/events with token, deduplicates seq, and cancels cleanly", async () => {
  const opened: { url: string; listeners: Map<string, ((ev: { data?: unknown }) => void)[]>; closed: boolean; source: EventSourceLike }[] = [];

  class FakeES implements EventSourceLike {
    readyState = 1;
    onopen: ((ev: unknown) => void) | null = null;
    onerror: ((ev: unknown) => void) | null = null;
    private readonly rec;
    constructor(url: string) {
      this.rec = { url, listeners: new Map<string, ((ev: { data?: unknown }) => void)[]>(), closed: false, source: this };
      opened.push(this.rec);
    }
    addEventListener(type: string, listener: (ev: { data?: unknown }) => void): void {
      const list = this.rec.listeners.get(type) ?? [];
      list.push(listener);
      this.rec.listeners.set(type, list);
    }
    close(): void {
      this.rec.closed = true;
      this.readyState = 2;
    }
  }

  const bridge = createHttpBridge({ baseUrl: "http://h:1/", token: "tok 1", EventSource: FakeES });

  // Unsubscribing synchronously before the dynamic import resolves must not leak an open EventSource.
  const stopEarly = bridge.bots.subscribe(() => undefined);
  stopEarly();
  await sleep(20);
  assert.equal(opened.length, 0);

  // Active subscription receives events, deduplicates seq, and forwards errors as Error instances.
  const seen: BotEvent[] = [];
  const errors: Error[] = [];
  const stop = bridge.bots.subscribe(
    (ev) => seen.push(ev),
    (err) => errors.push(err),
  );
  await sleep(20);

  assert.equal(opened.length, 1);
  const rec = opened[0];
  assert.ok(rec);
  assert.equal(rec.url, "http://h:1/v1/bots/events?token=tok%201");
  for (const type of BOT_EVENT_TYPES) {
    assert.ok(rec.listeners.has(type), `missing listener for ${type}`);
  }

  const emit = (type: string, data: unknown) => {
    for (const fn of rec.listeners.get(type) ?? []) fn({ data });
  };
  emit("bot.deleted", JSON.stringify({ type: "bot.deleted", seq: 2, bot_id: "b1" }));
  emit("bot.deleted", JSON.stringify({ type: "bot.deleted", seq: 2, bot_id: "b1" })); // duplicate seq ignored
  emit("bot.deleted", "not-json"); // malformed ignored
  emit("bot.deleted", JSON.stringify({ type: "bot.deleted", seq: 1, bot_id: "b2" })); // reconnect seq reset accepted
  rec.source.onerror?.("connection lost");

  assert.deepEqual(seen, [
    { type: "bot.deleted", seq: 2, bot_id: "b1" },
    { type: "bot.deleted", seq: 1, bot_id: "b2" },
  ]);
  assert.equal(errors.length, 1);
  assert.ok(errors[0] instanceof Error);

  stop();
  assert.equal(rec.closed, true);
});
