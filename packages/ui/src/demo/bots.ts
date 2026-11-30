import {
  BridgeError,
  type AccessMode,
  type Agent,
  type Approval,
  type ApprovalAnswer,
  type Bot,
  type BotComputerStatus,
  type BotEvent,
  type BotHandoff,
  type BotLibraryItem,
  type BotRoutine,
  type BotRoutineRun,
  type BotSkill,
  type BotTemplate,
  type BotsApi,
  type BotsOverview,
  type BotsSettings,
  type Bridge,
  type BridgeEvent,
  type ContextBreakdown,
  type FileContent,
  type FileEntry,
  type FileSearchMatch,
  type FileSearchParams,
  type FileStat,
  type InputAnswer,
  type InputRequest,
  type Message,
  type Project,
  type ProjectInput,
  type ProjectSession,
  type SubscribeHandlers,
  type WriteFileInput,
} from "@octo/agent-client";
import { clone } from "./store";

const HOST_PROJECT_ID = "__bots__";
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const LATENCY_MS = 45;

function svgDataUri(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg.trim())}`;
}

function generateWebhookSecret(): string {
  let hex = "";
  while (hex.length < 32) {
    hex += Math.floor(Math.random() * 0xffffffff)
      .toString(16)
      .padStart(8, "0");
  }
  return `octo_whk_${hex.slice(0, 32)}`;
}

const QA_SETTINGS_PREVIEW_SVG = svgDataUri(`
<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#14161d"/>
      <stop offset="100%" stop-color="#1c2030"/>
    </linearGradient>
  </defs>
  <rect width="640" height="360" rx="14" fill="url(#bg)"/>
  <rect x="20" y="20" width="600" height="320" rx="10" fill="#181b25" stroke="#2d3347"/>
  <circle cx="42" cy="40" r="5" fill="#f43f5e"/>
  <circle cx="58" cy="40" r="5" fill="#f59e0b"/>
  <circle cx="74" cy="40" r="5" fill="#10b981"/>
  <text x="96" y="44" fill="#cbd5e1" font-family="ui-sans-serif, system-ui, sans-serif" font-size="12" font-weight="600">PR #61 · Settings QA Pass 6</text>
  <rect x="492" y="30" width="110" height="20" rx="10" fill="#064e3b"/>
  <text x="547" y="44" text-anchor="middle" fill="#6ee7b7" font-family="ui-sans-serif, system-ui, sans-serif" font-size="11" font-weight="600">0 Regressions</text>
  <rect x="36" y="68" width="136" height="252" rx="8" fill="#12151e" stroke="#252b3d"/>
  <rect x="48" y="84" width="112" height="24" rx="6" fill="#2e2652"/>
  <text x="60" y="100" fill="#c4b5fd" font-family="ui-sans-serif, system-ui, sans-serif" font-size="11" font-weight="600">Providers</text>
  <text x="60" y="130" fill="#94a3b8" font-family="ui-sans-serif, system-ui, sans-serif" font-size="11">Models &amp; Router</text>
  <text x="60" y="156" fill="#94a3b8" font-family="ui-sans-serif, system-ui, sans-serif" font-size="11">Bots &amp; Routines</text>
  <text x="60" y="182" fill="#94a3b8" font-family="ui-sans-serif, system-ui, sans-serif" font-size="11">Remote Access</text>
  <rect x="188" y="68" width="416" height="116" rx="8" fill="#12151e" stroke="#252b3d"/>
  <text x="206" y="94" fill="#f8fafc" font-family="ui-sans-serif, system-ui, sans-serif" font-size="13" font-weight="600">Provider Readiness Grid</text>
  <text x="206" y="116" fill="#94a3b8" font-family="ui-monospace, monospace" font-size="11">spacing-audit: total=0 · contrast &gt;= 4.5:1</text>
  <rect x="206" y="132" width="118" height="36" rx="6" fill="#1d2333" stroke="#334155"/>
  <text x="220" y="154" fill="#6ee7b7" font-family="ui-sans-serif, system-ui, sans-serif" font-size="11">Claude · Ready</text>
  <rect x="336" y="132" width="118" height="36" rx="6" fill="#1d2333" stroke="#334155"/>
  <text x="350" y="154" fill="#6ee7b7" font-family="ui-sans-serif, system-ui, sans-serif" font-size="11">Router · Active</text>
  <rect x="466" y="132" width="122" height="36" rx="6" fill="#1d2333" stroke="#334155"/>
  <text x="480" y="154" fill="#fbbf24" font-family="ui-sans-serif, system-ui, sans-serif" font-size="11">Copilot · Login</text>
  <rect x="188" y="200" width="416" height="120" rx="8" fill="#12151e" stroke="#252b3d"/>
  <text x="206" y="226" fill="#f8fafc" font-family="ui-sans-serif, system-ui, sans-serif" font-size="13" font-weight="600">Checks Summary</text>
  <text x="206" y="252" fill="#34d399" font-family="ui-monospace, monospace" font-size="11">PASS  Desktop 1440px — layout aligned (0px drift)</text>
  <text x="206" y="274" fill="#34d399" font-family="ui-monospace, monospace" font-size="11">PASS  Narrow 768px  — action bar wraps cleanly</text>
  <text x="206" y="296" fill="#34d399" font-family="ui-monospace, monospace" font-size="11">PASS  Keyboard nav  — roving focus + Escape close</text>
</svg>
`);

const QA_DIFF_PREVIEW_SVG = svgDataUri(`
<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360">
  <rect width="640" height="360" rx="14" fill="#11131a"/>
  <rect x="20" y="20" width="292" height="320" rx="10" fill="#171a24" stroke="#2b3145"/>
  <rect x="328" y="20" width="292" height="320" rx="10" fill="#171a24" stroke="#2d4c3e"/>
  <text x="36" y="46" fill="#fda4af" font-family="ui-sans-serif, system-ui, sans-serif" font-size="12" font-weight="600">Before · Pass 5 (768px)</text>
  <text x="344" y="46" fill="#6ee7b7" font-family="ui-sans-serif, system-ui, sans-serif" font-size="12" font-weight="600">After · Pass 6 (768px)</text>
  <rect x="36" y="66" width="260" height="64" rx="8" fill="#1e2230" stroke="#7f1d1d"/>
  <rect x="48" y="80" width="132" height="14" rx="4" fill="#334155"/>
  <rect x="192" y="78" width="116" height="24" rx="6" fill="#9f1239"/>
  <text x="48" y="116" fill="#fda4af" font-family="ui-monospace, monospace" font-size="10">overflow-x: +12px clipped badge</text>
  <rect x="344" y="66" width="260" height="64" rx="8" fill="#1e2230" stroke="#065f46"/>
  <rect x="356" y="80" width="132" height="14" rx="4" fill="#334155"/>
  <rect x="506" y="78" width="84" height="24" rx="6" fill="#065f46"/>
  <text x="356" y="116" fill="#6ee7b7" font-family="ui-monospace, monospace" font-size="10">min-w-0 truncate · 0px overflow</text>
  <rect x="36" y="150" width="260" height="170" rx="8" fill="#12151e"/>
  <text x="52" y="182" fill="#94a3b8" font-family="ui-monospace, monospace" font-size="11">spacing-audit: 2 warnings</text>
  <text x="52" y="208" fill="#94a3b8" font-family="ui-monospace, monospace" font-size="11">CLS score: 0.04</text>
  <rect x="344" y="150" width="260" height="170" rx="8" fill="#12151e"/>
  <text x="360" y="182" fill="#34d399" font-family="ui-monospace, monospace" font-size="11">spacing-audit: total=0</text>
  <text x="360" y="208" fill="#34d399" font-family="ui-monospace, monospace" font-size="11">CLS score: 0.00</text>
  <text x="360" y="234" fill="#34d399" font-family="ui-monospace, monospace" font-size="11">Bundle delta: +0.4 kB gzip</text>
</svg>
`);

const BOT_TEMPLATES: BotTemplate[] = [
  {
    id: "octo-hub",
    name: "Octo Hub",
    role: "hub",
    summary: "Primary coordinator that summarizes workspace status and delegates specialized tasks to spoke bots.",
    charter: "Coordinate workspace teammates, deliver morning briefs, and delegate scoped QA or release tasks.",
    avatar_icon: "sparkles",
    avatar_color: "accent",
    access_mode: "supervised",
    unattended_policy: "draft_only",
    starter_routine: {
      name: "Morning workspace brief",
      instruction: "Summarize open pull requests, pending approvals, and overnight routine runs into a brief update.",
      cron_expr: "30 8 * * 1-5",
      schedule_summary: "Weekdays around 8:30 AM",
    },
  },
  {
    id: "repo-engineer",
    name: "Repo Engineer",
    role: "spoke",
    summary: "Runs visual QA passes, checks responsive layouts, and drafts PR release checklists.",
    charter: "Maintain linked repository PRs, verify visual QA reports, and publish structured findings to Library.",
    avatar_icon: "code",
    avatar_color: "violet",
    access_mode: "supervised",
    unattended_policy: "draft_only",
    starter_routine: {
      name: "Nightly PR QA sweep",
      instruction: "Check active pull requests, run layout and lint checks, and save a concise report to Library.",
      cron_expr: "0 22 * * 1-5",
      schedule_summary: "Weeknights around 10:00 PM",
    },
  },
  {
    id: "computer-admin",
    name: "Computer Admin",
    role: "spoke",
    summary: "Keeps the shared workspace tidy, audits dependencies, and watches disk usage.",
    charter: "Audit shared workspace disk usage, temporary caches, and dependency drift across linked projects.",
    avatar_icon: "terminal",
    avatar_color: "amber",
    access_mode: "supervised",
    unattended_policy: "draft_only",
    starter_routine: {
      name: "Daily workspace health check",
      instruction: "Check shared workspace disk usage and outdated packages; report only when action is needed.",
      cron_expr: "0 7 * * *",
      schedule_summary: "Daily around 7:00 AM",
    },
  },
  {
    id: "digest-watch",
    name: "Digest Watch",
    role: "spoke",
    summary: "Monitors release branches, CI pipelines, and webhook events for regressions.",
    charter: "Track release readiness, monitor CI status and webhook pings, and escalate blockers before tagging.",
    avatar_icon: "radar",
    avatar_color: "emerald",
    access_mode: "supervised",
    unattended_policy: "draft_only",
    starter_routine: {
      name: "Weekday release watch",
      instruction: "Inspect release branch checks and flag any failing jobs or unreviewed cherry-picks.",
      cron_expr: "0 10 * * 1-5",
      schedule_summary: "Weekdays around 10:00 AM",
    },
  },
];

type BotEventBody = BotEvent extends infer E ? (E extends BotEvent ? Omit<E, "seq"> : never) : never;
type ProjectEventBody = BridgeEvent extends infer E ? (E extends BridgeEvent ? Omit<E, "seq"> : never) : never;

type DemoBotsRuntime = {
  api: BotsApi;
  getHostProject(): Project;
  updateHostProject(patch: Partial<ProjectInput>): Project;
  listSessions(): ProjectSession[];
  listAgents(): Agent[];
  getAgent(agentId: string): Agent | undefined;
  listMessages(agentId: string): Message[];
  getSessionMessages(sessionId: string): Message[];
  listApprovals(sessionId?: string): Approval[];
  resolveApproval(approvalId: string, answer: ApprovalAnswer): void;
  listInputs(sessionId?: string): InputRequest[];
  submitInput(inputId: string, answer: InputAnswer): void;
  sendDefaultMessage(text: string): Message;
  sendSessionMessage(sessionId: string, text: string, opts?: { mode?: "agent" | "autopilot" | "ask" | "plan"; attachments?: string[] }): Message;
  stopDefault(): void;
  stopSession(sessionId: string): Bot | undefined;
  listFiles(folder: string, path: string): FileEntry[];
  readFile(folder: string, path: string): FileContent;
  writeFile(input: WriteFileInput): FileStat;
  searchFiles(params: FileSearchParams): FileSearchMatch[];
  getContext(agentId?: string): ContextBreakdown;
  subscribeProject(handlers: SubscribeHandlers): () => void;
};

function slugify(name: string): string {
  const clean = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return clean || "bot";
}

function createDemoBotsRuntime(firstProjectId?: string): DemoBotsRuntime {
  const now = Date.now();
  const iso = (offsetMs = 0) => new Date(now + offsetMs).toISOString();
  const nowIso = () => new Date().toISOString();
  const delay = () => new Promise((r) => setTimeout(r, LATENCY_MS));

  let idSeq = 100;
  const nextId = (prefix: string) => `${prefix}_${(++idSeq).toString(36)}`;
  let msgIdSeq = 200;
  const nextMsgId = () => ++msgIdSeq;

  let botSeq = 0;
  const botListeners = new Set<(ev: BotEvent) => void>();
  const emitBot = (body: BotEventBody) => {
    botSeq += 1;
    const ev: BotEvent = { ...body, seq: botSeq };
    for (const fn of botListeners) fn(clone(ev));
  };

  let projectSeq = 0;
  const projectListeners = new Set<SubscribeHandlers>();
  const emitProject = (body: ProjectEventBody) => {
    projectSeq += 1;
    const ev: BridgeEvent = { ...body, seq: projectSeq };
    for (const h of projectListeners) h.onEvent(clone(ev));
  };

  const pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const linkedFirst = firstProjectId ? [firstProjectId] : [];

  const bots: Bot[] = [
    {
      id: "bot_hub",
      slug: "octo-hub",
      name: "Octo Hub",
      role: "hub",
      charter: "Primary workspace Hub. Summarizes daily status, coordinates spoke bots, and routes PR QA and release handoffs.",
      avatar_icon: "sparkles",
      avatar_color: "accent",
      pinned: true,
      hidden: false,
      enabled: true,
      model: "acp:claude-code/claude-sonnet-5-5",
      access_mode: "supervised",
      unattended_policy: "draft_only",
      session_id: "ses_bot_hub",
      host_project_id: HOST_PROJECT_ID,
      linked_projects: linkedFirst,
      state: "idle",
      last_message: "Octo Bot finished QA Pass 6 on PR #61 — checklist approval is waiting for you.",
      last_activity_at: iso(-18 * MIN),
      pending_approvals: 0,
      pending_inputs: 0,
      needs_you: false,
      routine_count: 1,
      active_routine_count: 1,
      library_count: 1,
      suggested_actions: [
        {
          id: "create-routine",
          label: "Create a routine",
          description: "Schedule a recurring brief or automated check",
          prompt: "Create a routine to ",
        },
        {
          id: "delegate-qa",
          label: "Delegate QA pass",
          description: "Ask Octo Bot to verify the latest branch",
          prompt: "Delegate a fresh QA pass on the current PR to Octo Bot",
        },
        {
          id: "workspace-brief",
          label: "Morning brief",
          description: "Summarize open handoffs and pending approvals",
          prompt: "Summarize open handoffs, pending approvals, and routine health",
        },
      ],
      created_at: iso(-14 * DAY),
      updated_at: iso(-18 * MIN),
    },
    {
      id: "bot_octo",
      slug: "octo-bot",
      name: "Octo Bot",
      role: "spoke",
      charter: "Maintains PR #61 QA passes, captures responsive UI previews, and drafts release checklists for linked repos.",
      avatar_icon: "code",
      avatar_color: "violet",
      pinned: true,
      hidden: false,
      enabled: true,
      model: "acp:claude-code/claude-sonnet-5-5",
      access_mode: "supervised",
      unattended_policy: "draft_only",
      session_id: "ses_bot_octo",
      host_project_id: HOST_PROJECT_ID,
      linked_projects: linkedFirst,
      state: "waiting",
      last_message: "QA Pass 6 passed with 0 regressions. Waiting for approval to post the checklist to PR #61.",
      last_activity_at: iso(-12 * MIN),
      pending_approvals: 1,
      pending_inputs: 0,
      needs_you: true,
      routine_count: 1,
      active_routine_count: 1,
      library_count: 6,
      suggested_actions: [
        {
          id: "rerun-qa",
          label: "Re-run QA audit",
          description: "Check spacing and bundle budget on PR #61",
          prompt: "Run a quick QA pass and update QA_PASS6.md",
        },
        {
          id: "summarize-library",
          label: "Compare Pass 5 vs 6",
          description: "Diff findings between QA_PASS5.md and QA_PASS6.md",
          prompt: "Compare QA_PASS5.md and QA_PASS6.md and list what changed",
        },
      ],
      created_at: iso(-12 * DAY),
      updated_at: iso(-12 * MIN),
    },
    {
      id: "bot_admin",
      slug: "computer-admin",
      name: "Computer Admin",
      role: "spoke",
      charter: "Monitors shared workspace disk usage, temporary caches, and dependency drift across local folders.",
      avatar_icon: "terminal",
      avatar_color: "amber",
      pinned: false,
      hidden: false,
      enabled: true,
      model: "acp:claude-code/claude-haiku-5-5",
      access_mode: "supervised",
      unattended_policy: "draft_only",
      session_id: "ses_bot_admin",
      host_project_id: HOST_PROJECT_ID,
      linked_projects: [],
      state: "idle",
      last_message: "Workspace disk at 17.6 MB; 2 minor devDependency updates available.",
      last_activity_at: iso(-5 * HOUR),
      pending_approvals: 0,
      pending_inputs: 0,
      needs_you: false,
      routine_count: 1,
      active_routine_count: 0,
      library_count: 1,
      suggested_actions: [
        {
          id: "check-disk",
          label: "Audit disk & caches",
          description: "Inspect workspace folders and temp artifacts",
          prompt: "Check workspace disk usage and list safe temporary files to clear",
        },
      ],
      created_at: iso(-10 * DAY),
      updated_at: iso(-5 * HOUR),
    },
    {
      id: "bot_release",
      slug: "release-watch",
      name: "Release Watch",
      role: "spoke",
      charter: "Watches release branch CI, GitHub release webhooks, and tag readiness every weekday morning.",
      avatar_icon: "radar",
      avatar_color: "emerald",
      pinned: false,
      hidden: false,
      enabled: true,
      model: "acp:claude-code/claude-haiku-5-5",
      access_mode: "supervised",
      unattended_policy: "draft_only",
      session_id: "ses_bot_release",
      host_project_id: HOST_PROJECT_ID,
      linked_projects: linkedFirst,
      state: "idle",
      last_message: "Release branch green across 4/4 CI jobs; 1 burst webhook skipped by hourly rate guard.",
      last_activity_at: iso(-2 * HOUR),
      pending_approvals: 0,
      pending_inputs: 0,
      needs_you: false,
      routine_count: 2,
      active_routine_count: 2,
      library_count: 1,
      suggested_actions: [
        {
          id: "check-release",
          label: "Check release branch",
          description: "Verify CI status and changelog diff",
          prompt: "Check the current release branch status and list any open blockers",
        },
      ],
      created_at: iso(-8 * DAY),
      updated_at: iso(-2 * HOUR),
    },
  ];

  let settings: BotsSettings = {
    enabled: true,
    hub_bot_id: "bot_hub",
    delegation_enabled: true,
    max_concurrent: 4,
    timezone: "UTC",
    default_unattended_policy: "draft_only",
    hourly_routine_limit: 200,
    per_routine_hourly_limit: 60,
  };

  let computer: BotComputerStatus = {
    backend_kind: "local_workspace",
    state: "idle",
    workspace_path: "/Users/maya/.local/share/octo/bots/workspace",
    host_project_id: HOST_PROJECT_ID,
    active_bots: [],
    active_procs: 0,
    disk_used_bytes: 18_432_000,
    last_active_at: iso(-12 * MIN),
  };

  const routinesByBot = new Map<string, BotRoutine[]>([
    [
      "bot_hub",
      [
        {
          id: "rtn_hub_brief",
          bot_id: "bot_hub",
          name: "Morning workspace brief",
          instruction:
            "Summarize active PRs, overnight routine runs, and pending approvals across linked projects. Never merge or post externally without approval.",
          skill_id: "skl_morning_brief",
          trigger_kind: "cron",
          cron_expr: "30 8 * * 1-5",
          timezone: "UTC",
          schedule_summary: "Weekdays around 8:30 AM",
          has_webhook_secret: false,
          notify_on: "always",
          enabled: true,
          last_run_at: iso(-3 * HOUR),
          next_run_at: iso(21 * HOUR),
          last_status: "succeeded",
          created_at: iso(-14 * DAY),
          updated_at: iso(-3 * HOUR),
        },
      ],
    ],
    [
      "bot_octo",
      [
        {
          id: "rtn_octo_qa",
          bot_id: "bot_octo",
          name: "Nightly PR #61 QA sweep",
          instruction:
            "Run spacing audit, lint, and screenshot preview checks on PR #61. Save findings to Library and pause for approval before commenting on GitHub.",
          skill_id: "skl_qa_pass",
          trigger_kind: "cron",
          cron_expr: "0 22 * * 1-5",
          timezone: "UTC",
          schedule_summary: "Weeknights around 10:00 PM",
          has_webhook_secret: false,
          notify_on: "changes_only",
          enabled: true,
          last_run_at: iso(-2 * DAY + 2 * HOUR),
          next_run_at: iso(8 * HOUR),
          last_status: "succeeded",
          created_at: iso(-10 * DAY),
          updated_at: iso(-2 * DAY + 2 * HOUR),
        },
      ],
    ],
    [
      "bot_admin",
      [
        {
          id: "rtn_admin_health",
          bot_id: "bot_admin",
          name: "Local workspace health & dependency check",
          instruction: "Inspect workspace disk usage, temp cache size, and outdated packages. Summarize actionable items without deleting files.",
          trigger_kind: "cron",
          cron_expr: "0 7 * * *",
          timezone: "UTC",
          schedule_summary: "Daily around 7:00 AM",
          has_webhook_secret: false,
          notify_on: "changes_only",
          enabled: false,
          last_run_at: iso(-5 * HOUR),
          next_run_at: iso(19 * HOUR),
          last_status: "succeeded",
          created_at: iso(-9 * DAY),
          updated_at: iso(-5 * HOUR),
        },
      ],
    ],
    [
      "bot_release",
      [
        {
          id: "rtn_release_watch",
          bot_id: "bot_release",
          name: "Weekday release watch",
          instruction: "Check release branch CI runs, verify tag readiness, and flag any unmerged hotfixes.",
          skill_id: "skl_pr_health",
          trigger_kind: "cron",
          cron_expr: "0 10 * * 1-5",
          timezone: "UTC",
          schedule_summary: "Weekdays around 10:00 AM",
          has_webhook_secret: true,
          webhook_url: "/v1/webhooks/routines/rtn_release_watch",
          notify_on: "changes_only",
          enabled: true,
          last_run_at: iso(-2 * HOUR),
          next_run_at: iso(22 * HOUR),
          last_status: "succeeded",
          created_at: iso(-8 * DAY),
          updated_at: iso(-2 * HOUR),
        },
        {
          id: "rtn_release_hook",
          bot_id: "bot_release",
          name: "Release webhook listener",
          instruction: "Verify incoming GitHub release/tag webhook payloads and summarize CI artifact checksums.",
          trigger_kind: "webhook",
          cron_expr: "",
          timezone: "UTC",
          schedule_summary: "On incoming webhook",
          has_webhook_secret: true,
          webhook_url: "/v1/webhooks/routines/rtn_release_hook",
          notify_on: "always",
          enabled: true,
          last_run_at: iso(-95 * MIN),
          last_status: "skipped_rate_limit",
          created_at: iso(-6 * DAY),
          updated_at: iso(-95 * MIN),
        },
      ],
    ],
  ]);

  const runsByRoutine = new Map<string, BotRoutineRun[]>([
    [
      "rtn_hub_brief",
      [
        {
          id: "run_hub_1",
          routine_id: "rtn_hub_brief",
          routine_name: "Morning workspace brief",
          bot_id: "bot_hub",
          trigger_source: "schedule",
          status: "succeeded",
          turn_message_id: 101,
          summary: "Posted morning brief: 2 open PRs, PR #61 ready for QA pass 6, Release Watch green.",
          started_at: iso(-3 * HOUR),
          finished_at: iso(-3 * HOUR + 11_000),
        },
        {
          id: "run_hub_0",
          routine_id: "rtn_hub_brief",
          routine_name: "Morning workspace brief",
          bot_id: "bot_hub",
          trigger_source: "schedule",
          status: "succeeded",
          summary: "Yesterday's brief: Atlas API tests green, QA Pass 5 flagged 12px mobile overflow.",
          started_at: iso(-1 * DAY - 3 * HOUR),
          finished_at: iso(-1 * DAY - 3 * HOUR + 9_000),
        },
      ],
    ],
    [
      "rtn_octo_qa",
      [
        {
          id: "run_octo_pass5",
          routine_id: "rtn_octo_qa",
          routine_name: "Nightly PR #61 QA sweep",
          bot_id: "bot_octo",
          trigger_source: "schedule",
          status: "succeeded",
          turn_message_id: 110,
          summary: "Completed Pass 5 on PR #61: saved QA_PASS5.md with 1 narrow-viewport overflow warning.",
          started_at: iso(-2 * DAY + 2 * HOUR),
          finished_at: iso(-2 * DAY + 2 * HOUR + 18_000),
        },
      ],
    ],
    [
      "rtn_admin_health",
      [
        {
          id: "run_admin_1",
          routine_id: "rtn_admin_health",
          routine_name: "Local workspace health & dependency check",
          bot_id: "bot_admin",
          trigger_source: "schedule",
          status: "succeeded",
          turn_message_id: 130,
          summary: "Disk 17.6 MB (healthy); 2 minor devDependency updates noted.",
          started_at: iso(-5 * HOUR),
          finished_at: iso(-5 * HOUR + 6_000),
        },
        {
          id: "run_admin_0",
          routine_id: "rtn_admin_health",
          routine_name: "Local workspace health & dependency check",
          bot_id: "bot_admin",
          trigger_source: "schedule",
          status: "succeeded",
          summary: "All shared directories clean; 0 stale lockfiles.",
          started_at: iso(-1 * DAY - 5 * HOUR),
          finished_at: iso(-1 * DAY - 5 * HOUR + 5_000),
        },
      ],
    ],
    [
      "rtn_release_watch",
      [
        {
          id: "run_rel_3",
          routine_id: "rtn_release_watch",
          routine_name: "Weekday release watch",
          bot_id: "bot_release",
          trigger_source: "schedule",
          status: "succeeded",
          turn_message_id: 140,
          summary: "Release branch green (4/4 CI jobs). No blocking regressions.",
          started_at: iso(-2 * HOUR),
          finished_at: iso(-2 * HOUR + 14_000),
        },
        {
          id: "run_rel_2",
          routine_id: "rtn_release_watch",
          routine_name: "Weekday release watch",
          bot_id: "bot_release",
          trigger_source: "webhook",
          status: "skipped_rate_limit",
          payload_preview: '{"event":"check_suite","action":"completed"}',
          summary: "Skipped by per-routine hourly burst guard after duplicate CI webhook retries.",
          started_at: iso(-2 * HOUR - 20 * MIN),
          finished_at: iso(-2 * HOUR - 20 * MIN + 200),
        },
        {
          id: "run_rel_1",
          routine_id: "rtn_release_watch",
          routine_name: "Weekday release watch",
          bot_id: "bot_release",
          trigger_source: "schedule",
          status: "succeeded",
          summary: "Verified v0.9.3 tag artifacts and changelog parity.",
          started_at: iso(-1 * DAY - 2 * HOUR),
          finished_at: iso(-1 * DAY - 2 * HOUR + 12_000),
        },
      ],
    ],
    [
      "rtn_release_hook",
      [
        {
          id: "run_hook_2",
          routine_id: "rtn_release_hook",
          routine_name: "Release webhook listener",
          bot_id: "bot_release",
          trigger_source: "webhook",
          status: "skipped_rate_limit",
          payload_preview: '{"ref":"refs/tags/v0.9.4-rc2","sender":"ci-bot"}',
          summary: "Burst delivery throttled (rate limit window active).",
          started_at: iso(-95 * MIN),
          finished_at: iso(-95 * MIN + 150),
        },
        {
          id: "run_hook_1",
          routine_id: "rtn_release_hook",
          routine_name: "Release webhook listener",
          bot_id: "bot_release",
          trigger_source: "webhook",
          status: "succeeded",
          payload_preview: '{"ref":"refs/tags/v0.9.4-rc1","sender":"ci-bot"}',
          summary: "Validated checksums for v0.9.4-rc1 across Linux and macOS artifacts.",
          started_at: iso(-4 * HOUR),
          finished_at: iso(-4 * HOUR + 8_000),
        },
      ],
    ],
  ]);

  const handoffs: BotHandoff[] = [
    {
      id: "hnd_qa_pass6",
      from_bot_id: "bot_hub",
      from_bot_name: "Octo Hub",
      to_bot_id: "bot_octo",
      to_bot_name: "Octo Bot",
      title: "Run QA pass 6 on PR #61",
      brief: "Re-verify provider settings alignment at 768px and 1440px, capture preview screenshots, and save QA_PASS6.md to Library.",
      artifact_paths: ["shared/handoffs/hnd_qa_pass6.md", "bots/octo-bot/QA_PASS5.md"],
      acceptance_criteria: "Zero spacing-audit warnings, updated screenshots in Library, and draft PR release checklist paused for approval.",
      status: "completed",
      request_message_id: 114,
      response_message_id: 115,
      result_summary: "QA Pass 6 completed with 0 regressions; saved QA_PASS6.md and preview screenshots. Checklist comment paused for approval.",
      created_at: iso(-35 * MIN),
      updated_at: iso(-18 * MIN),
    },
  ];

  const libraryByBot = new Map<string, BotLibraryItem[]>([
    [
      "bot_hub",
      [
        {
          id: "lib_hub_brief",
          bot_id: "bot_hub",
          kind: "file",
          title: "Morning_Brief_Today.md",
          path_or_url: "bots/octo-hub/Morning_Brief_Today.md",
          mime_type: "text/markdown",
          size_bytes: 1_840,
          message_id: 102,
          pinned: true,
          preview_text:
            "# Morning Workspace Brief\n\n- **PR #61**: QA Pass 6 delegated to Octo Bot and completed (0 regressions).\n- **Approvals**: 1 pending on Octo Bot (`Publish release checklist to PR #61?`).\n- **Release Watch**: 4/4 CI checks green.",
          created_at: iso(-3 * HOUR),
        },
      ],
    ],
    [
      "bot_octo",
      [
        {
          id: "lib_octo_pass6",
          bot_id: "bot_octo",
          kind: "file",
          title: "QA_PASS6.md",
          path_or_url: "bots/octo-bot/QA_PASS6.md",
          mime_type: "text/markdown",
          size_bytes: 4_820,
          message_id: 115,
          pinned: false,
          preview_text:
            "# QA Pass 6 — PR #61\n\n- **Spacing audit**: `total=0`\n- **Desktop 1440px**: Provider cards aligned with zero drift.\n- **Narrow 768px**: Status pill truncation fixed (`min-w-0 truncate`, 0px overflow).\n- **Keyboard nav**: Roving list focus and Escape dismiss verified.",
          created_at: iso(-15 * MIN),
        },
        {
          id: "lib_octo_pass5",
          bot_id: "bot_octo",
          kind: "file",
          title: "QA_PASS5.md",
          path_or_url: "bots/octo-bot/QA_PASS5.md",
          mime_type: "text/markdown",
          size_bytes: 4_190,
          message_id: 111,
          pinned: false,
          preview_text:
            "# QA Pass 5 — PR #61\n\n- **Spacing audit**: 2 warnings on narrow 768px viewport.\n- **Finding**: Provider status badge overflowed its card by 12px.\n- **Next step**: Apply `min-w-0 truncate` and re-run Pass 6.",
          created_at: iso(-2 * DAY + 2 * HOUR),
        },
        {
          id: "lib_octo_metrics",
          bot_id: "bot_octo",
          kind: "page",
          title: "PR61_Metrics.html",
          path_or_url: "bots/octo-bot/PR61_Metrics.html",
          mime_type: "text/html",
          size_bytes: 12_640,
          message_id: 115,
          pinned: false,
          preview_text:
            "<!doctype html><html><body><h1>PR #61 Metrics</h1><ul><li>Spacing warnings: 0</li><li>Bundle delta: +0.4 kB gzip</li><li>Test suite: 148 passed</li></ul></body></html>",
          created_at: iso(-16 * MIN),
        },
        {
          id: "lib_octo_shot_settings",
          bot_id: "bot_octo",
          kind: "media",
          title: "PR #61 Settings QA Preview",
          path_or_url: "bots/octo-bot/pr61-settings-preview.svg",
          mime_type: "image/svg+xml",
          size_bytes: 28_400,
          message_id: 115,
          pinned: false,
          preview_url: QA_SETTINGS_PREVIEW_SVG,
          created_at: iso(-17 * MIN),
        },
        {
          id: "lib_octo_shot_diff",
          bot_id: "bot_octo",
          kind: "media",
          title: "PR #61 Responsive Diff",
          path_or_url: "bots/octo-bot/pr61-responsive-diff.svg",
          mime_type: "image/svg+xml",
          size_bytes: 24_100,
          message_id: 115,
          pinned: false,
          preview_url: QA_DIFF_PREVIEW_SVG,
          created_at: iso(-17 * MIN),
        },
        {
          id: "lib_octo_pinned_report",
          bot_id: "bot_octo",
          kind: "file",
          title: "Release_Checklist_PR61.md",
          path_or_url: "bots/octo-bot/Release_Checklist_PR61.md",
          mime_type: "text/markdown",
          size_bytes: 2_310,
          message_id: 115,
          pinned: true,
          preview_text:
            "# Release Checklist — PR #61\n\n- [x] `pnpm lint` clean (0 errors)\n- [x] `pnpm --filter @octo/ui test` passing\n- [x] Spacing audit `total=0`\n- [ ] Post checklist comment on GitHub PR #61 (awaiting approval)",
          created_at: iso(-14 * MIN),
        },
      ],
    ],
    [
      "bot_admin",
      [
        {
          id: "lib_admin_health",
          bot_id: "bot_admin",
          kind: "file",
          title: "Workspace_Health_Report.md",
          path_or_url: "bots/computer-admin/Workspace_Health_Report.md",
          mime_type: "text/markdown",
          size_bytes: 1_520,
          message_id: 131,
          pinned: true,
          preview_text:
            "# Workspace Health\n\n- Disk usage: **17.6 MB** (temp cache: 11.4 MB reclaimable)\n- Active background processes: `0`\n- Minor devDependency updates available: `tsx`, `eslint`",
          created_at: iso(-5 * HOUR),
        },
      ],
    ],
    [
      "bot_release",
      [
        {
          id: "lib_release_status",
          bot_id: "bot_release",
          kind: "file",
          title: "Release_Watch_Summary.md",
          path_or_url: "bots/release-watch/Release_Watch_Summary.md",
          mime_type: "text/markdown",
          size_bytes: 1_960,
          message_id: 141,
          pinned: true,
          preview_text:
            "# Release Watch — Weekday 10:00 AM\n\n- `main` CI: 4/4 green\n- Candidate tag: `v0.9.4-rc2`\n- Webhook burst guard skipped 1 duplicate retry safely.",
          created_at: iso(-2 * HOUR),
        },
      ],
    ],
  ]);

  const skills: BotSkill[] = [
    {
      id: "skl_pr_health",
      slug: "weekly-pr-health",
      name: "Weekly PR health",
      description: "Checks open pull requests, flaky CI jobs, and stale review threads across linked repositories.",
      scope: "all",
      instructions_md:
        "# Weekly PR Health\n\n1. Inspect open PRs and CI check runs.\n2. Group blockers by repository and age.\n3. Highlight PRs waiting on review or approval.\n4. Save a concise markdown summary to Library without mutating git state.",
      requires_approval: false,
      created_at: iso(-20 * DAY),
      updated_at: iso(-4 * DAY),
    },
    {
      id: "skl_qa_pass",
      slug: "qa-screenshot-pass",
      name: "QA screenshot pass",
      description: "Runs spacing audit and captures desktop + narrow-viewport preview screenshots for UI pull requests.",
      scope: "all",
      instructions_md:
        "# QA Screenshot Pass\n\n1. Verify `spacing-audit` reports `total=0`.\n2. Capture 1440px desktop and 768px narrow previews.\n3. Publish `QA_PASS<N>.md` and preview images to Library.\n4. Pause for approval before posting any comment to GitHub.",
      requires_approval: false,
      created_at: iso(-18 * DAY),
      updated_at: iso(-2 * DAY),
    },
    {
      id: "skl_morning_brief",
      slug: "morning-brief",
      name: "Morning brief",
      description: "Compiles a concise weekday briefing of overnight routine runs, pending approvals, and delegated handoffs.",
      scope: "all",
      instructions_md:
        "# Morning Brief\n\n1. Summarize succeeded and rate-limited routine runs from the past 24 hours.\n2. List any bot waiting on user approval or input.\n3. Propose at most three concrete next actions.",
      requires_approval: false,
      created_at: iso(-16 * DAY),
      updated_at: iso(-3 * DAY),
    },
  ];

  const messagesByBot = new Map<string, Message[]>([
    [
      "bot_hub",
      [
        {
          id: 101,
          agent_id: "agt_bot_hub",
          session_id: "ses_bot_hub",
          role: "user",
          content: [{ type: "text", text: "Run scheduled routine: Morning workspace brief" }],
          created_at: iso(-3 * HOUR),
        },
        {
          id: 102,
          agent_id: "agt_bot_hub",
          session_id: "ses_bot_hub",
          role: "assistant",
          content: [
            {
              type: "text",
              text: "Good morning! Here is today's workspace brief:\n\n- **PR #61** has the narrow-viewport fix pushed and is ready for QA Pass 6.\n- **Release Watch** reports `4/4` green CI jobs on the release branch.\n- **Computer Admin** has its daily check paused; disk usage is healthy at `17.6 MB`.\n\nSaved `Morning_Brief_Today.md` to Library.",
            },
          ],
          created_at: iso(-3 * HOUR + 10_000),
        },
        {
          id: 103,
          agent_id: "agt_bot_hub",
          session_id: "ses_bot_hub",
          role: "user",
          content: [{ type: "text", text: "Ask Octo Bot to run QA pass 6 on PR #61 and draft the release checklist." }],
          created_at: iso(-36 * MIN),
        },
        {
          id: 104,
          agent_id: "agt_bot_hub",
          session_id: "ses_bot_hub",
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "tu_hub_delegate_1",
              name: "delegate_to_bot",
              input: {
                to_bot: "octo-bot",
                title: "Run QA pass 6 on PR #61",
                brief: "Re-verify provider settings alignment at 768px and 1440px, capture preview screenshots, and save QA_PASS6.md.",
              },
            },
            {
              type: "tool_result",
              tool_use_id: "tu_hub_delegate_1",
              content: '{"handoff_id":"hnd_qa_pass6","status":"completed"}',
              is_error: false,
              duration_ms: 420,
            },
            {
              type: "text",
              text: "Delegated **Run QA pass 6 on PR #61** to **Octo Bot**. It finished with **0 regressions**, saved `QA_PASS6.md` and two preview screenshots to its Library, and paused for your approval before posting the checklist comment to PR #61.",
            },
          ],
          created_at: iso(-18 * MIN),
        },
      ],
    ],
    [
      "bot_octo",
      [
        {
          id: 110,
          agent_id: "agt_bot_octo",
          session_id: "ses_bot_octo",
          role: "user",
          content: [{ type: "text", text: "Run scheduled routine: Nightly PR #61 QA sweep" }],
          created_at: iso(-2 * DAY + 2 * HOUR),
        },
        {
          id: 111,
          agent_id: "agt_bot_octo",
          session_id: "ses_bot_octo",
          role: "assistant",
          content: [
            {
              type: "text",
              text: "Finished **QA Pass 5** on PR #61 and saved `QA_PASS5.md` to Library.\n\n- Desktop 1440px passed cleanly.\n- Narrow 768px flagged a **12px horizontal overflow** on the provider status badge.\n\nNo external comments were posted (`draft_only` unattended policy).",
            },
          ],
          created_at: iso(-2 * DAY + 2 * HOUR + 18_000),
        },
        {
          id: 112,
          agent_id: "agt_bot_octo",
          session_id: "ses_bot_octo",
          role: "user",
          content: [{ type: "text", text: "What's the smallest fix for the 768px badge overflow?" }],
          created_at: iso(-1 * DAY - 2 * HOUR),
        },
        {
          id: 113,
          agent_id: "agt_bot_octo",
          session_id: "ses_bot_octo",
          role: "assistant",
          content: [
            {
              type: "text",
              text: "Add `min-w-0 truncate` on the provider title container and `shrink-0` on the readiness pill. Once that commit lands on PR #61, trigger Pass 6 and I'll re-capture the responsive diff.",
            },
          ],
          created_at: iso(-1 * DAY - 2 * HOUR + 14_000),
        },
        {
          id: 114,
          agent_id: "agt_bot_octo",
          session_id: "ses_bot_octo",
          role: "user",
          content: [
            {
              type: "text",
              text: "Handoff from Octo Hub — Run QA pass 6 on PR #61: Re-verify provider settings alignment at 768px and 1440px, capture preview screenshots, and save QA_PASS6.md to Library.",
            },
          ],
          created_at: iso(-35 * MIN),
        },
        {
          id: 115,
          agent_id: "agt_bot_octo",
          session_id: "ses_bot_octo",
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "tu_octo_audit",
              name: "bash",
              input: { command: "node packages/ui/scripts/spacing-audit.mjs --viewport 768,1440" },
            },
            {
              type: "tool_result",
              tool_use_id: "tu_octo_audit",
              content: "viewport=1440 warnings=0\nviewport=768 warnings=0\ntotal=0",
              is_error: false,
              duration_ms: 1_340,
            },
            {
              type: "text",
              text: `**QA Pass 6 complete — 0 regressions.**\n\nI verified both 1440px and 768px layouts, compiled \`PR61_Metrics.html\`, and saved \`QA_PASS6.md\` plus two preview captures to Library:\n\n![PR #61 Settings QA Preview](${QA_SETTINGS_PREVIEW_SVG})\n\nThe draft release checklist is ready. Approve the command below to post it to **PR #61**.`,
            },
          ],
          created_at: iso(-12 * MIN),
        },
      ],
    ],
    [
      "bot_admin",
      [
        {
          id: 130,
          agent_id: "agt_bot_admin",
          session_id: "ses_bot_admin",
          role: "user",
          content: [{ type: "text", text: "Run scheduled routine: Local workspace health & dependency check" }],
          created_at: iso(-5 * HOUR),
        },
        {
          id: 131,
          agent_id: "agt_bot_admin",
          session_id: "ses_bot_admin",
          role: "assistant",
          content: [
            {
              type: "text",
              text: "Workspace health check finished:\n\n- Shared workspace size: **17.6 MB** (11.4 MB in temp scratch caches).\n- Background worker processes: **0**.\n- Two minor devDependency updates available (`tsx`, `eslint`).\n\nRoutine is currently paused — toggle it back on anytime from Routines.",
            },
          ],
          created_at: iso(-5 * HOUR + 6_000),
        },
      ],
    ],
    [
      "bot_release",
      [
        {
          id: 140,
          agent_id: "agt_bot_release",
          session_id: "ses_bot_release",
          role: "user",
          content: [{ type: "text", text: "Run scheduled routine: Weekday release watch" }],
          created_at: iso(-2 * HOUR),
        },
        {
          id: 141,
          agent_id: "agt_bot_release",
          session_id: "ses_bot_release",
          role: "assistant",
          content: [
            {
              type: "text",
              text: "Release branch status at **10:00 AM UTC**:\n\n- **CI**: 4/4 jobs green (`router`, `harness`, `desktop`, `e2e`).\n- **Candidate**: `v0.9.4-rc2` artifacts verified.\n- **Webhook guard**: 1 duplicate delivery burst was cleanly skipped (`skipped_rate_limit`).",
            },
          ],
          created_at: iso(-2 * HOUR + 14_000),
        },
      ],
    ],
  ]);

  const approvalsByBot = new Map<string, Approval[]>([
    [
      "bot_octo",
      [
        {
          id: "apr_bot_pr61_checklist",
          agent_id: "agt_bot_octo",
          session_id: "ses_bot_octo",
          agent_label: "Octo Bot",
          turn_id: 114,
          kind: "command",
          title: "Publish release checklist to PR #61?",
          detail: {
            command: "gh pr comment 61 --body-file bots/octo-bot/QA_PASS6.md",
          },
          no_turn_grant: true,
          created_at: iso(-12 * MIN),
        },
      ],
    ],
  ]);

  const inputsByBot = new Map<string, InputRequest[]>();

  const findBot = (botId: string): Bot => {
    const bot = bots.find((b) => b.id === botId);
    if (!bot) throw new BridgeError(404, "not_found", `bot ${botId} not found`);
    return bot;
  };

  const findBotBySession = (sessionId: string): Bot | undefined => bots.find((b) => b.session_id === sessionId);

  const syncBotCounts = (bot: Bot) => {
    const rList = routinesByBot.get(bot.id) ?? [];
    const lList = libraryByBot.get(bot.id) ?? [];
    const aList = approvalsByBot.get(bot.id) ?? [];
    const iList = inputsByBot.get(bot.id) ?? [];
    bot.routine_count = rList.length;
    bot.active_routine_count = rList.filter((r) => r.enabled).length;
    bot.library_count = lList.length;
    bot.pending_approvals = aList.length;
    bot.pending_inputs = iList.length;
    bot.needs_you = aList.length + iList.length > 0;
  };

  const setActiveInComputer = (botId: string, active: boolean) => {
    const next = new Set(computer.active_bots);
    if (active) next.add(botId);
    else next.delete(botId);
    computer = {
      ...computer,
      active_bots: [...next],
      active_procs: next.size,
      state: next.size > 0 ? "active" : computer.state === "active" ? "idle" : computer.state,
      last_active_at: nowIso(),
    };
    emitBot({ type: "computer.status", computer: clone(computer) });
  };

  const promoteHub = (newHubId: string) => {
    for (const b of bots) {
      if (b.id !== newHubId && b.role === "hub") {
        b.role = "spoke";
        b.updated_at = nowIso();
        emitBot({ type: "bot.updated", bot: clone(b) });
      }
    }
    if (settings.hub_bot_id !== newHubId) {
      settings = { ...settings, hub_bot_id: newHubId };
      emitBot({ type: "settings.updated", settings: clone(settings) });
    }
  };

  const buildOverview = (): BotsOverview => ({
    bots: clone(bots),
    settings: clone(settings),
    computer: clone(computer),
    templates: clone(BOT_TEMPLATES),
    host_project_id: HOST_PROJECT_ID,
  });

  const buildReplyText = (bot: Bot, userText: string): string => {
    const lower = userText.toLowerCase();
    if (lower.includes("routine") || lower.includes("schedule")) {
      return `I can set that up as a recurring routine under **${bot.name}**. Open the **Routines** drawer to pick the cron schedule or webhook trigger, and I'll run it in \`${bot.unattended_policy}\` mode by default.`;
    }
    if (bot.role === "hub" && (lower.includes("delegate") || lower.includes("qa") || lower.includes("pr"))) {
      return `Got it — I'll coordinate with **Octo Bot** and keep you posted here once the scoped handoff finishes.`;
    }
    if (lower.includes("disk") || lower.includes("clean") || lower.includes("health")) {
      return `Current shared workspace usage is **${(computer.disk_used_bytes / (1024 * 1024)).toFixed(1)} MB** with \`${computer.active_procs}\` active processes. Everything looks healthy.`;
    }
    return `Acknowledged from **${bot.name}**: "${userText.trim()}". I've logged this in my persistent thread and updated my workspace context.`;
  };

  const toAgent = (bot: Bot): Agent => ({
    id: `agt_${bot.id}`,
    project_id: HOST_PROJECT_ID,
    session_id: bot.session_id,
    parent_id: null,
    depth: 0,
    role: "orchestrator",
    title: bot.name,
    task: bot.charter,
    model: bot.model || "claude-sonnet-5-5",
    tier: null,
    status: bot.state === "working" || bot.state === "waiting" ? "running" : bot.state === "failed" ? "failed" : "idle",
    result: null,
    error: null,
    spawn_tool_use_id: null,
    input_tokens: 0,
    output_tokens: 0,
    created_at: bot.created_at,
    started_at: bot.created_at,
    finished_at: bot.last_activity_at ?? null,
  });

  const toSession = (bot: Bot): ProjectSession => {
    const msgs = messagesByBot.get(bot.id) ?? [];
    const exchanges = msgs.filter((m) => m.role === "user").length;
    const isDefault = bot.id === (settings.hub_bot_id || bots[0]?.id);
    return {
      id: bot.session_id,
      kind: "main",
      title: bot.name,
      state: bot.state,
      model: bot.model || "claude-sonnet-5-5",
      started_at: bot.created_at,
      last_activity_at: bot.last_activity_at ?? bot.updated_at,
      exchanges,
      children: 0,
      current: isDefault,
      default: isDefault,
      archived: false,
      root_agent_id: `agt_${bot.id}`,
      can_message: true,
      needs_you: bot.needs_you,
      pending_approvals: bot.pending_approvals,
      pending_inputs: bot.pending_inputs,
    };
  };

  const enqueueBotTurn = (bot: Bot, text: string): Message => {
    const prevTimer = pendingTimers.get(bot.id);
    if (prevTimer) {
      clearTimeout(prevTimer);
      pendingTimers.delete(bot.id);
    }
    const msgs = messagesByBot.get(bot.id) ?? [];
    messagesByBot.set(bot.id, msgs);
    const agentId = `agt_${bot.id}`;
    const userMsg: Message = {
      id: nextMsgId(),
      agent_id: agentId,
      session_id: bot.session_id,
      role: "user",
      content: [{ type: "text", text }],
      created_at: nowIso(),
    };
    msgs.push(userMsg);
    emitProject({ type: "message.created", message: clone(userMsg) });

    bot.state = "working";
    bot.last_message = text;
    bot.last_activity_at = userMsg.created_at;
    bot.updated_at = userMsg.created_at;
    emitProject({ type: "agent.updated", agent: clone(toAgent(bot)) });
    emitProject({ type: "session.updated", session: clone(toSession(bot)) });
    emitBot({ type: "bot.updated", bot: clone(bot) });
    setActiveInComputer(bot.id, true);

    const timer = setTimeout(() => {
      pendingTimers.delete(bot.id);
      if (!bots.some((b) => b.id === bot.id)) return;
      const replyText = buildReplyText(bot, text);
      const reply: Message = {
        id: nextMsgId(),
        agent_id: agentId,
        session_id: bot.session_id,
        role: "assistant",
        content: [{ type: "text", text: replyText }],
        created_at: nowIso(),
      };
      msgs.push(reply);
      emitProject({ type: "message.created", message: clone(reply) });

      syncBotCounts(bot);
      bot.state = bot.needs_you ? "waiting" : "idle";
      bot.last_message = replyText;
      bot.last_activity_at = reply.created_at;
      bot.updated_at = reply.created_at;
      emitProject({ type: "agent.updated", agent: clone(toAgent(bot)) });
      emitProject({ type: "turn.finished", agent_id: agentId, status: "completed", error: null });
      emitProject({ type: "session.updated", session: clone(toSession(bot)) });
      emitBot({ type: "bot.updated", bot: clone(bot) });
      setActiveInComputer(bot.id, false);
    }, 600);
    pendingTimers.set(bot.id, timer);
    return clone(userMsg);
  };

  const stopBotTurn = (bot: Bot): Bot => {
    const timer = pendingTimers.get(bot.id);
    if (timer) {
      clearTimeout(timer);
      pendingTimers.delete(bot.id);
    }
    const agentId = `agt_${bot.id}`;
    bot.state = "stopped";
    bot.updated_at = nowIso();
    emitProject({ type: "agent.updated", agent: clone(toAgent(bot)) });
    emitProject({ type: "turn.finished", agent_id: agentId, status: "cancelled", error: null });
    emitProject({ type: "session.updated", session: clone(toSession(bot)) });
    emitBot({ type: "bot.updated", bot: clone(bot) });
    setActiveInComputer(bot.id, false);
    return clone(bot);
  };

  const resolveBotApproval = (approvalId: string, answer: ApprovalAnswer) => {
    for (const bot of bots) {
      const list = approvalsByBot.get(bot.id);
      if (!list) continue;
      const idx = list.findIndex((a) => a.id === approvalId);
      if (idx < 0) continue;
      const [approval] = list.splice(idx, 1);
      syncBotCounts(bot);
      bot.state = bot.needs_you ? "waiting" : "idle";
      const noteText =
        answer.decision === "deny"
          ? `Approval declined for **${approval?.title ?? "action"}**. Nothing was posted externally.`
          : `Approved **${approval?.title ?? "action"}** — posted release checklist to PR #61 and updated Library.`;
      const reply: Message = {
        id: nextMsgId(),
        agent_id: `agt_${bot.id}`,
        session_id: bot.session_id,
        role: "assistant",
        content: [{ type: "text", text: noteText }],
        created_at: nowIso(),
      };
      const msgs = messagesByBot.get(bot.id) ?? [];
      messagesByBot.set(bot.id, msgs);
      msgs.push(reply);
      bot.last_message = noteText;
      bot.last_activity_at = reply.created_at;
      bot.updated_at = reply.created_at;
      emitProject({ type: "approval.resolved", id: approvalId, decision: answer.decision });
      emitProject({ type: "message.created", message: clone(reply) });
      emitBot({ type: "bot.updated", bot: clone(bot) });
      return;
    }
    throw new BridgeError(404, "not_found", `approval ${approvalId} not found`);
  };

  const submitBotInput = (inputId: string, answer: InputAnswer) => {
    for (const bot of bots) {
      const list = inputsByBot.get(bot.id);
      if (!list) continue;
      const idx = list.findIndex((i) => i.id === inputId);
      if (idx < 0) continue;
      list.splice(idx, 1);
      syncBotCounts(bot);
      bot.state = bot.needs_you ? "waiting" : "idle";
      bot.updated_at = nowIso();
      emitProject({
        type: "input.resolved",
        id: inputId,
        status: answer.skip ? "skipped" : "submitted",
        provided: [],
        values: answer.values ?? {},
      });
      emitBot({ type: "bot.updated", bot: clone(bot) });
      return;
    }
    throw new BridgeError(404, "not_found", `input ${inputId} not found`);
  };

  const api: BotsApi = {
    list: async () => {
      await delay();
      return buildOverview();
    },
    bootstrap: async () => {
      await delay();
      if (!bots.some((b) => b.role === "hub")) {
        const created = await api.create({
          name: "Octo Hub",
          role: "hub",
          charter: BOT_TEMPLATES[0]?.charter ?? "Primary workspace Hub.",
          avatar_icon: "sparkles",
          avatar_color: "accent",
          pinned: true,
        });
        settings = { ...settings, hub_bot_id: created.id };
        emitBot({ type: "settings.updated", settings: clone(settings) });
      }
      return buildOverview();
    },
    updateSettings: async (patch) => {
      await delay();
      settings = { ...settings, ...patch };
      if (patch.hub_bot_id) {
        const target = bots.find((b) => b.id === patch.hub_bot_id);
        if (target && target.role !== "hub") {
          target.role = "hub";
          target.updated_at = nowIso();
          promoteHub(target.id);
          emitBot({ type: "bot.updated", bot: clone(target) });
        }
      }
      emitBot({ type: "settings.updated", settings: clone(settings) });
      return clone(settings);
    },
    create: async (input) => {
      await delay();
      if (!input.name.trim()) throw new BridgeError(400, "invalid_request", "bot name is required");
      const tpl = input.template_id ? BOT_TEMPLATES.find((t) => t.id === input.template_id) : undefined;
      const id = nextId("bot");
      const slugBase = slugify(input.slug ?? input.name);
      let slug = slugBase;
      for (let n = 2; bots.some((b) => b.slug === slug); n++) slug = `${slugBase}-${n}`;
      const ts = nowIso();
      const role = input.role ?? tpl?.role ?? "spoke";
      const bot: Bot = {
        id,
        slug,
        name: input.name.trim(),
        role,
        charter: input.charter ?? tpl?.charter ?? "",
        avatar_icon: input.avatar_icon ?? tpl?.avatar_icon ?? "bot",
        avatar_color: input.avatar_color ?? tpl?.avatar_color ?? "violet",
        pinned: input.pinned ?? false,
        hidden: false,
        enabled: true,
        model: input.model ?? "",
        access_mode: input.access_mode ?? tpl?.access_mode ?? "supervised",
        unattended_policy: input.unattended_policy ?? tpl?.unattended_policy ?? settings.default_unattended_policy,
        session_id: `ses_${id}`,
        host_project_id: HOST_PROJECT_ID,
        linked_projects: input.linked_projects ? [...input.linked_projects] : [],
        state: "idle",
        pending_approvals: 0,
        pending_inputs: 0,
        needs_you: false,
        routine_count: 0,
        active_routine_count: 0,
        library_count: 0,
        suggested_actions: [{ id: "create-routine", label: "Create a routine", prompt: "Create a routine to " }],
        created_at: ts,
        updated_at: ts,
      };
      bots.push(bot);
      messagesByBot.set(id, []);
      routinesByBot.set(id, []);
      libraryByBot.set(id, []);

      if (tpl?.starter_routine) {
        const rtn: BotRoutine = {
          id: nextId("rtn"),
          bot_id: id,
          name: tpl.starter_routine.name,
          instruction: tpl.starter_routine.instruction,
          trigger_kind: "cron",
          cron_expr: tpl.starter_routine.cron_expr,
          timezone: settings.timezone,
          schedule_summary: tpl.starter_routine.schedule_summary,
          has_webhook_secret: false,
          notify_on: "changes_only",
          enabled: true,
          created_at: ts,
          updated_at: ts,
        };
        routinesByBot.set(id, [rtn]);
        syncBotCounts(bot);
        emitBot({ type: "routine.updated", routine: clone(rtn) });
      }
      if (role === "hub") promoteHub(id);
      emitBot({ type: "bot.updated", bot: clone(bot) });
      return clone(bot);
    },
    get: async (botId) => {
      await delay();
      const bot = findBot(botId);
      return {
        bot: clone(bot),
        routines: clone(routinesByBot.get(botId) ?? []),
        handoffs: clone(handoffs.filter((h) => h.from_bot_id === botId || h.to_bot_id === botId)),
        library_recent: clone((libraryByBot.get(botId) ?? []).slice(0, 10)),
      };
    },
    update: async (botId, patch) => {
      await delay();
      const bot = findBot(botId);
      if (patch.name !== undefined) bot.name = patch.name;
      if (patch.role !== undefined) bot.role = patch.role;
      if (patch.charter !== undefined) bot.charter = patch.charter;
      if (patch.avatar_icon !== undefined) bot.avatar_icon = patch.avatar_icon;
      if (patch.avatar_color !== undefined) bot.avatar_color = patch.avatar_color;
      if (patch.pinned !== undefined) bot.pinned = patch.pinned;
      if (patch.hidden !== undefined) bot.hidden = patch.hidden;
      if (patch.enabled !== undefined) bot.enabled = patch.enabled;
      if (patch.model !== undefined) bot.model = patch.model;
      if (patch.access_mode !== undefined) bot.access_mode = patch.access_mode;
      if (patch.unattended_policy !== undefined) bot.unattended_policy = patch.unattended_policy;
      if (patch.linked_projects !== undefined) bot.linked_projects = [...patch.linked_projects];
      bot.updated_at = nowIso();
      if (patch.role === "hub") promoteHub(bot.id);
      emitBot({ type: "bot.updated", bot: clone(bot) });
      return clone(bot);
    },
    delete: async (botId) => {
      await delay();
      const bot = findBot(botId);
      if (bot.state === "working") {
        throw new BridgeError(409, "bot_running", "Stop the bot before deleting it.");
      }
      const idx = bots.findIndex((b) => b.id === botId);
      if (idx >= 0) bots.splice(idx, 1);
      const removedRoutines = routinesByBot.get(botId) ?? [];
      for (const r of removedRoutines) runsByRoutine.delete(r.id);
      routinesByBot.delete(botId);
      libraryByBot.delete(botId);
      messagesByBot.delete(botId);
      approvalsByBot.delete(botId);
      inputsByBot.delete(botId);
      emitBot({ type: "bot.deleted", bot_id: botId });
      if (settings.hub_bot_id === botId) {
        const nextHub = bots[0];
        if (nextHub) {
          nextHub.role = "hub";
          nextHub.updated_at = nowIso();
          settings = { ...settings, hub_bot_id: nextHub.id };
          emitBot({ type: "bot.updated", bot: clone(nextHub) });
        } else {
          settings = { ...settings, hub_bot_id: "" };
        }
        emitBot({ type: "settings.updated", settings: clone(settings) });
      }
    },
    getThread: async (botId) => {
      await delay();
      const bot = findBot(botId);
      const rList = routinesByBot.get(botId) ?? [];
      const runs = rList.flatMap((r) => runsByRoutine.get(r.id) ?? []);
      return {
        bot: clone(bot),
        host_project_id: HOST_PROJECT_ID,
        session_id: bot.session_id,
        messages: clone(messagesByBot.get(botId) ?? []),
        compactions: [],
        handoffs: clone(handoffs.filter((h) => h.from_bot_id === botId || h.to_bot_id === botId)),
        routine_runs: clone(runs),
        approvals: clone(approvalsByBot.get(botId) ?? []),
        inputs: clone(inputsByBot.get(botId) ?? []),
      };
    },
    sendMessage: async (botId, text) => {
      await delay();
      const bot = findBot(botId);
      const message = enqueueBotTurn(bot, text);
      return { message };
    },
    stop: async (botId) => {
      await delay();
      const bot = findBot(botId);
      return stopBotTurn(bot);
    },
    listRoutines: async (botId) => {
      await delay();
      findBot(botId);
      return clone(routinesByBot.get(botId) ?? []);
    },
    createRoutine: async (botId, input) => {
      await delay();
      const bot = findBot(botId);
      const id = nextId("rtn");
      const ts = nowIso();
      const isWebhook = input.trigger_kind === "webhook";
      const secret = isWebhook ? generateWebhookSecret() : undefined;
      const routine: BotRoutine = {
        id,
        bot_id: botId,
        name: input.name,
        instruction: input.instruction,
        ...(input.skill_id !== undefined ? { skill_id: input.skill_id } : {}),
        trigger_kind: input.trigger_kind,
        cron_expr: input.cron_expr ?? (input.trigger_kind === "cron" ? "0 9 * * 1-5" : ""),
        timezone: input.timezone ?? settings.timezone,
        schedule_summary:
          input.schedule_summary ??
          (input.trigger_kind === "webhook" ? "On incoming webhook" : input.trigger_kind === "event" ? "On workspace event" : "Weekdays around 9:00 AM"),
        has_webhook_secret: isWebhook,
        ...(isWebhook ? { webhook_url: `/v1/webhooks/routines/${id}` } : {}),
        ...(input.event_filter !== undefined ? { event_filter: { ...input.event_filter } } : {}),
        notify_on: input.notify_on ?? "changes_only",
        enabled: input.enabled ?? true,
        created_at: ts,
        updated_at: ts,
      };
      const list = routinesByBot.get(botId) ?? [];
      list.push(routine);
      routinesByBot.set(botId, list);
      syncBotCounts(bot);
      bot.updated_at = ts;
      emitBot({ type: "routine.updated", routine: clone(routine) });
      emitBot({ type: "bot.updated", bot: clone(bot) });
      return {
        routine: clone(routine),
        ...(secret !== undefined ? { webhook_secret: secret } : {}),
      };
    },
    updateRoutine: async (botId, routineId, patch) => {
      await delay();
      const bot = findBot(botId);
      const list = routinesByBot.get(botId) ?? [];
      const routine = list.find((r) => r.id === routineId);
      if (!routine) throw new BridgeError(404, "not_found", `routine ${routineId} not found`);
      if (patch.name !== undefined) routine.name = patch.name;
      if (patch.instruction !== undefined) routine.instruction = patch.instruction;
      if (patch.skill_id !== undefined) routine.skill_id = patch.skill_id;
      if (patch.trigger_kind !== undefined) routine.trigger_kind = patch.trigger_kind;
      if (patch.cron_expr !== undefined) routine.cron_expr = patch.cron_expr;
      if (patch.timezone !== undefined) routine.timezone = patch.timezone;
      if (patch.schedule_summary !== undefined) routine.schedule_summary = patch.schedule_summary;
      if (patch.event_filter !== undefined) routine.event_filter = { ...patch.event_filter };
      if (patch.notify_on !== undefined) routine.notify_on = patch.notify_on;
      if (patch.enabled !== undefined) routine.enabled = patch.enabled;
      routine.updated_at = nowIso();
      syncBotCounts(bot);
      bot.updated_at = routine.updated_at;
      emitBot({ type: "routine.updated", routine: clone(routine) });
      emitBot({ type: "bot.updated", bot: clone(bot) });
      return clone(routine);
    },
    deleteRoutine: async (botId, routineId) => {
      await delay();
      const bot = findBot(botId);
      const list = routinesByBot.get(botId) ?? [];
      const idx = list.findIndex((r) => r.id === routineId);
      if (idx < 0) throw new BridgeError(404, "not_found", `routine ${routineId} not found`);
      list.splice(idx, 1);
      runsByRoutine.delete(routineId);
      syncBotCounts(bot);
      bot.updated_at = nowIso();
      emitBot({ type: "routine.updated", bot_id: botId, routine_id: routineId, deleted: true });
      emitBot({ type: "bot.updated", bot: clone(bot) });
    },
    testRoutine: async (botId, routineId) => {
      await delay();
      const bot = findBot(botId);
      const routine = (routinesByBot.get(botId) ?? []).find((r) => r.id === routineId);
      if (!routine) throw new BridgeError(404, "not_found", `routine ${routineId} not found`);
      const startedAt = nowIso();
      const triggerMsgId = nextMsgId();
      const run: BotRoutineRun = {
        id: nextId("run"),
        routine_id: routineId,
        routine_name: routine.name,
        bot_id: botId,
        trigger_source: "manual_test",
        status: "running",
        turn_message_id: triggerMsgId,
        started_at: startedAt,
      };
      const runs = [run, ...(runsByRoutine.get(routineId) ?? [])].slice(0, 20);
      runsByRoutine.set(routineId, runs);
      bot.state = "working";
      bot.updated_at = startedAt;
      emitBot({ type: "routine.run", run: clone(run) });
      emitBot({ type: "bot.updated", bot: clone(bot) });
      setActiveInComputer(bot.id, true);

      setTimeout(() => {
        if (!bots.some((b) => b.id === botId)) return;
        const finishedAt = nowIso();
        const summary = `Test run of "${routine.name}" succeeded (${bot.unattended_policy} policy; no external side effects).`;
        run.status = "succeeded";
        run.finished_at = finishedAt;
        run.summary = summary;
        routine.last_run_at = finishedAt;
        routine.last_status = "succeeded";
        routine.updated_at = finishedAt;

        const msgs = messagesByBot.get(botId) ?? [];
        messagesByBot.set(botId, msgs);
        const agentId = `agt_${botId}`;
        const promptMsg: Message = {
          id: triggerMsgId,
          agent_id: agentId,
          session_id: bot.session_id,
          role: "user",
          content: [{ type: "text", text: `Manual test run: ${routine.name}` }],
          created_at: startedAt,
        };
        const replyMsg: Message = {
          id: nextMsgId(),
          agent_id: agentId,
          session_id: bot.session_id,
          role: "assistant",
          content: [{ type: "text", text: summary }],
          created_at: finishedAt,
        };
        msgs.push(promptMsg, replyMsg);
        emitProject({ type: "message.created", message: clone(promptMsg) });
        emitProject({ type: "message.created", message: clone(replyMsg) });

        syncBotCounts(bot);
        bot.state = bot.needs_you ? "waiting" : "idle";
        bot.last_message = summary;
        bot.last_activity_at = finishedAt;
        bot.updated_at = finishedAt;
        emitBot({ type: "routine.run", run: clone(run) });
        emitBot({ type: "routine.updated", routine: clone(routine) });
        emitBot({ type: "bot.updated", bot: clone(bot) });
        setActiveInComputer(bot.id, false);
      }, 450);

      return clone(run);
    },
    rotateRoutineWebhook: async (botId, routineId) => {
      await delay();
      findBot(botId);
      const routine = (routinesByBot.get(botId) ?? []).find((r) => r.id === routineId);
      if (!routine) throw new BridgeError(404, "not_found", `routine ${routineId} not found`);
      const secret = generateWebhookSecret();
      routine.has_webhook_secret = true;
      routine.webhook_url ??= `/v1/webhooks/routines/${routineId}`;
      routine.updated_at = nowIso();
      emitBot({ type: "routine.updated", routine: clone(routine) });
      return { routine: clone(routine), webhook_secret: secret };
    },
    listRoutineRuns: async (botId, routineId) => {
      await delay();
      findBot(botId);
      return clone((runsByRoutine.get(routineId) ?? []).slice(0, 20));
    },
    listLibrary: async (botId, params) => {
      await delay();
      findBot(botId);
      let items = libraryByBot.get(botId) ?? [];
      if (params?.kind !== undefined) items = items.filter((i) => i.kind === params.kind);
      if (params?.pinned !== undefined) items = items.filter((i) => i.pinned === params.pinned);
      if (params?.q) {
        const needle = params.q.toLowerCase();
        items = items.filter(
          (i) =>
            i.title.toLowerCase().includes(needle) || i.path_or_url.toLowerCase().includes(needle) || (i.preview_text?.toLowerCase().includes(needle) ?? false),
        );
      }
      return clone(items);
    },
    createLibraryItem: async (botId, input) => {
      await delay();
      const bot = findBot(botId);
      const item: BotLibraryItem = {
        id: nextId("lib"),
        bot_id: botId,
        kind: input.kind,
        title: input.title,
        path_or_url: input.path_or_url,
        ...(input.mime_type !== undefined ? { mime_type: input.mime_type } : {}),
        size_bytes: input.size_bytes ?? 0,
        ...(input.message_id !== undefined ? { message_id: input.message_id } : {}),
        pinned: false,
        created_at: nowIso(),
      };
      const list = libraryByBot.get(botId) ?? [];
      list.unshift(item);
      libraryByBot.set(botId, list);
      syncBotCounts(bot);
      bot.updated_at = item.created_at;
      emitBot({ type: "library.updated", item: clone(item) });
      emitBot({ type: "bot.updated", bot: clone(bot) });
      return clone(item);
    },
    updateLibraryItem: async (botId, itemId, patch) => {
      await delay();
      findBot(botId);
      const list = libraryByBot.get(botId) ?? [];
      const item = list.find((i) => i.id === itemId);
      if (!item) throw new BridgeError(404, "not_found", `library item ${itemId} not found`);
      if (patch.pinned !== undefined) item.pinned = patch.pinned;
      if (patch.title !== undefined) item.title = patch.title;
      emitBot({ type: "library.updated", item: clone(item) });
      return clone(item);
    },
    deleteLibraryItem: async (botId, itemId) => {
      await delay();
      const bot = findBot(botId);
      const list = libraryByBot.get(botId) ?? [];
      const idx = list.findIndex((i) => i.id === itemId);
      if (idx < 0) throw new BridgeError(404, "not_found", `library item ${itemId} not found`);
      list.splice(idx, 1);
      syncBotCounts(bot);
      bot.updated_at = nowIso();
      emitBot({ type: "library.updated", bot_id: botId, item_id: itemId, deleted: true });
      emitBot({ type: "bot.updated", bot: clone(bot) });
    },
    listHandoffs: async (botId) => {
      await delay();
      findBot(botId);
      return clone(handoffs.filter((h) => h.from_bot_id === botId || h.to_bot_id === botId));
    },
    listSkills: async () => {
      await delay();
      return clone(skills);
    },
    createSkill: async (input) => {
      await delay();
      const ts = nowIso();
      const skill: BotSkill = {
        id: nextId("skl"),
        slug: slugify(input.slug ?? input.name),
        name: input.name,
        description: input.description,
        scope: input.scope ?? "all",
        instructions_md: input.instructions_md,
        requires_approval: input.requires_approval ?? false,
        created_at: ts,
        updated_at: ts,
      };
      skills.push(skill);
      return clone(skill);
    },
    updateSkill: async (skillId, patch) => {
      await delay();
      const skill = skills.find((s) => s.id === skillId);
      if (!skill) throw new BridgeError(404, "not_found", `skill ${skillId} not found`);
      if (patch.name !== undefined) skill.name = patch.name;
      if (patch.description !== undefined) skill.description = patch.description;
      if (patch.scope !== undefined) skill.scope = patch.scope;
      if (patch.instructions_md !== undefined) skill.instructions_md = patch.instructions_md;
      if (patch.requires_approval !== undefined) skill.requires_approval = patch.requires_approval;
      skill.updated_at = nowIso();
      return clone(skill);
    },
    deleteSkill: async (skillId) => {
      await delay();
      const idx = skills.findIndex((s) => s.id === skillId);
      if (idx < 0) throw new BridgeError(404, "not_found", `skill ${skillId} not found`);
      skills.splice(idx, 1);
    },
    getComputer: async () => {
      await delay();
      return clone(computer);
    },
    wakeComputer: async () => {
      await delay();
      computer = { ...computer, state: "waking", last_active_at: nowIso() };
      emitBot({ type: "computer.status", computer: clone(computer) });
      setTimeout(() => {
        if (computer.state !== "waking") return;
        computer = {
          ...computer,
          state: "active",
          active_procs: Math.max(1, computer.active_bots.length),
          last_active_at: nowIso(),
        };
        emitBot({ type: "computer.status", computer: clone(computer) });
      }, 750);
      return clone(computer);
    },
    resetComputerTemp: async () => {
      await delay();
      computer = {
        ...computer,
        disk_used_bytes: Math.min(computer.disk_used_bytes, 6_400_000),
        last_active_at: nowIso(),
      };
      emitBot({ type: "computer.status", computer: clone(computer) });
      return clone(computer);
    },
    subscribe(onEvent) {
      botListeners.add(onEvent);
      return () => {
        botListeners.delete(onEvent);
      };
    },
  };

  const hostModels = {
    orchestrator: "acp:claude-code/claude-sonnet-5-5",
    fast: "acp:claude-code/claude-haiku-5-5",
    balanced: "acp:claude-code/claude-sonnet-5-5",
    deep: "acp:claude-code/claude-opus-5-5",
  };
  let hostAccess: AccessMode = "supervised";
  let hostInstructions = "";

  const getHostProject = (): Project => {
    const hub = bots.find((b) => b.id === settings.hub_bot_id) ?? bots[0];
    return {
      id: HOST_PROJECT_ID,
      name: "Bots",
      description: "Internal execution host for Octo Bots",
      status: bots.some((b) => b.state === "working") ? "running" : "idle",
      folder_count: 1,
      agent_count: bots.length,
      created_at: iso(-14 * DAY),
      updated_at: nowIso(),
      instructions: hostInstructions,
      folders: [{ id: "fld_bots_workspace", label: "workspace", path: computer.workspace_path }],
      models: { ...hostModels },
      max_depth: 3,
      access: hostAccess,
      memory: { context: "full", recent_exchanges: 5, auto_memory: "off" },
      orchestrator_agent_id: hub ? `agt_${hub.id}` : "agt_bot_hub",
      accepts_images: true,
    };
  };

  // Seeded virtual workspace files so opening Files in the __bots__ Dock shows real bot outputs.
  const virtualFiles = new Map<string, { content: string; mtime: string }>();
  for (const list of libraryByBot.values()) {
    for (const item of list) {
      if (item.preview_text && !/^https?:\/\//i.test(item.path_or_url)) {
        virtualFiles.set(item.path_or_url.replace(/^\/+/, ""), { content: item.preview_text, mtime: item.created_at });
      }
    }
  }
  virtualFiles.set("shared/handoffs/hnd_qa_pass6.md", {
    content: "# Handoff — Run QA pass 6 on PR #61\n\n- **From**: Octo Hub\n- **To**: Octo Bot\n- **Status**: Completed (0 regressions)\n",
    mtime: iso(-18 * MIN),
  });

  const listFiles = (_folder: string, dirPath: string): FileEntry[] => {
    const prefix = dirPath ? `${dirPath.replace(/^\/+|\/+$/g, "")}/` : "";
    const dirs = new Set<string>();
    const files: FileEntry[] = [];
    for (const [fullPath, entry] of virtualFiles.entries()) {
      if (!fullPath.startsWith(prefix)) continue;
      const rest = fullPath.slice(prefix.length);
      const slash = rest.indexOf("/");
      if (slash >= 0) {
        dirs.add(rest.slice(0, slash));
      } else {
        files.push({ name: rest, path: fullPath, type: "file", size: entry.content.length });
      }
    }
    const dirEntries: FileEntry[] = [...dirs].sort().map((name) => ({ name, path: `${prefix}${name}`, type: "dir", size: 0 }));
    files.sort((a, b) => a.name.localeCompare(b.name));
    return [...dirEntries, ...files];
  };

  const readFile = (folder: string, filePath: string): FileContent => {
    const clean = filePath.replace(/^\/+/, "");
    const entry = virtualFiles.get(clean);
    if (!entry) throw new BridgeError(404, "not_found", `file ${clean} not found`);
    return { folder, path: clean, content: entry.content, size: entry.content.length, mtime: entry.mtime };
  };

  const writeFile = (input: WriteFileInput): FileStat => {
    const clean = input.path.replace(/^\/+/, "");
    const mtime = nowIso();
    virtualFiles.set(clean, { content: input.content, mtime });
    return { folder: input.folder, path: clean, size: input.content.length, mtime };
  };

  const searchFiles = (params: FileSearchParams): FileSearchMatch[] => {
    const q = params.q.trim().toLowerCase();
    if (!q) return [];
    const out: FileSearchMatch[] = [];
    for (const [fullPath, entry] of virtualFiles.entries()) {
      if (params.mode === "name") {
        if (fullPath.toLowerCase().includes(q)) out.push({ folder: "workspace", path: fullPath });
      } else {
        const lines = entry.content.split("\n");
        for (let i = 0; i < lines.length; i++) {
          const text = lines[i] ?? "";
          if (text.toLowerCase().includes(q)) {
            out.push({ folder: "workspace", path: fullPath, line: i + 1, preview: text });
            break;
          }
        }
      }
      if (params.limit && out.length >= params.limit) break;
    }
    return out;
  };

  const defaultBot = (): Bot => {
    const bot = bots.find((b) => b.id === settings.hub_bot_id) ?? bots[0];
    if (!bot) throw new BridgeError(404, "not_found", "no bots available");
    return bot;
  };

  return {
    api,
    getHostProject,
    updateHostProject: (patch) => {
      if (patch.models) Object.assign(hostModels, patch.models);
      if (patch.access) hostAccess = patch.access;
      if (patch.instructions !== undefined) hostInstructions = patch.instructions;
      return getHostProject();
    },
    listSessions: () => bots.map(toSession),
    listAgents: () => bots.map(toAgent),
    getAgent: (agentId) => {
      const bot = bots.find((b) => `agt_${b.id}` === agentId);
      return bot ? toAgent(bot) : undefined;
    },
    listMessages: (agentId) => {
      const bot = bots.find((b) => `agt_${b.id}` === agentId);
      return bot ? clone(messagesByBot.get(bot.id) ?? []) : [];
    },
    getSessionMessages: (sessionId) => {
      const bot = findBotBySession(sessionId);
      return bot ? clone(messagesByBot.get(bot.id) ?? []) : [];
    },
    listApprovals: (sessionId) => {
      const all = [...approvalsByBot.values()].flat();
      return clone(sessionId ? all.filter((a) => a.session_id === sessionId) : all);
    },
    resolveApproval: resolveBotApproval,
    listInputs: (sessionId) => {
      const all = [...inputsByBot.values()].flat();
      return clone(sessionId ? all.filter((i) => i.session_id === sessionId) : all);
    },
    submitInput: submitBotInput,
    sendDefaultMessage: (text) => enqueueBotTurn(defaultBot(), text),
    sendSessionMessage: (sessionId, text) => {
      const bot = findBotBySession(sessionId);
      if (!bot) throw new BridgeError(404, "not_found", `bot session ${sessionId} not found`);
      return enqueueBotTurn(bot, text);
    },
    stopDefault: () => {
      const bot = bots.find((b) => b.id === settings.hub_bot_id) ?? bots[0];
      if (bot) stopBotTurn(bot);
    },
    stopSession: (sessionId) => {
      const bot = findBotBySession(sessionId);
      return bot ? stopBotTurn(bot) : undefined;
    },
    listFiles,
    readFile,
    writeFile,
    searchFiles,
    getContext: (agentId) => {
      const bot = agentId ? bots.find((b) => `agt_${b.id}` === agentId) : bots[0];
      const msgs = bot ? (messagesByBot.get(bot.id) ?? []) : [];
      const chars = msgs.reduce((n, m) => n + JSON.stringify(m.content).length, 0);
      const tokens = Math.max(420, Math.round(chars / 4));
      return {
        agent_id: bot ? `agt_${bot.id}` : "agt_bot_hub",
        model: bot?.model || hostModels.orchestrator,
        window_tokens: 200_000,
        used_tokens: tokens + 800,
        estimated: true,
        parts: [
          { key: "system", tokens: 800 },
          { key: "messages", tokens },
        ],
      };
    },
    subscribeProject(handlers) {
      let active = true;
      setTimeout(() => {
        if (!active) return;
        projectListeners.add(handlers);
        handlers.onOpen?.();
      }, LATENCY_MS);
      return () => {
        active = false;
        projectListeners.delete(handlers);
      };
    },
  };
}

/**
 * Attaches the seeded interactive Bots API to a demo bridge and handles internal `__bots__` host project calls
 * (sessions, agents, transcripts, files, queue, approvals, inputs, and SSE) without exposing `__bots__` in `listProjects()`.
 */
export function withDemoBots(base: Bridge, firstProjectId?: string): Bridge {
  const rt = createDemoBotsRuntime(firstProjectId);
  const delay = () => new Promise((r) => setTimeout(r, LATENCY_MS));

  return {
    ...base,
    bots: rt.api,
    getProject: async (id) => (id === HOST_PROJECT_ID ? (await delay(), rt.getHostProject()) : base.getProject(id)),
    updateProject: async (id, patch) => (id === HOST_PROJECT_ID ? (await delay(), rt.updateHostProject(patch)) : base.updateProject(id, patch)),
    listAgents: async (id) => (id === HOST_PROJECT_ID ? (await delay(), rt.listAgents()) : base.listAgents(id)),
    getAgent: async (id, agentId) => {
      if (id !== HOST_PROJECT_ID) return base.getAgent(id, agentId);
      await delay();
      const agent = rt.getAgent(agentId);
      if (!agent) throw new BridgeError(404, "not_found", "agent not found");
      return agent;
    },
    listNotes: async (id) => (id === HOST_PROJECT_ID ? (await delay(), []) : base.listNotes(id)),
    listSessions: async (id, params) => {
      if (id === HOST_PROJECT_ID) {
        await delay();
        return rt.listSessions();
      }
      return base.listSessions ? base.listSessions(id, params) : [];
    },
    listMessages: async (id, agentId) => (id === HOST_PROJECT_ID ? (await delay(), rt.listMessages(agentId)) : base.listMessages(id, agentId)),
    getTranscript: async (id, agentId, opts) => {
      if (id !== HOST_PROJECT_ID) return base.getTranscript(id, agentId, opts);
      await delay();
      const messages = opts?.sessionId ? rt.getSessionMessages(opts.sessionId) : rt.listMessages(agentId);
      return { messages, compactions: [] };
    },
    getSessionTranscript: async (id, sessionId) => {
      if (id === HOST_PROJECT_ID) {
        await delay();
        return { messages: rt.getSessionMessages(sessionId), compactions: [] };
      }
      if (base.getSessionTranscript) return base.getSessionTranscript(id, sessionId);
      return { messages: [], compactions: [] };
    },
    sendMessage: async (id, text) => (id === HOST_PROJECT_ID ? (await delay(), rt.sendDefaultMessage(text)) : base.sendMessage(id, text)),
    sendOrQueueMessage: async (id, text, opts) => {
      if (id === HOST_PROJECT_ID) {
        await delay();
        return { message: rt.sendDefaultMessage(text) };
      }
      if (base.sendOrQueueMessage) return base.sendOrQueueMessage(id, text, opts);
      return { message: await base.sendMessage(id, text) };
    },
    cancelTurn: async (id) => (id === HOST_PROJECT_ID ? (await delay(), rt.stopDefault()) : base.cancelTurn(id)),
    sendSessionMessage: async (id, sessionId, text, opts) => {
      if (id === HOST_PROJECT_ID) {
        await delay();
        return { message: rt.sendSessionMessage(sessionId, text, opts) };
      }
      return base.sendSessionMessage(id, sessionId, text, opts);
    },
    stopSession: async (id, sessionId) => {
      if (id === HOST_PROJECT_ID) {
        await delay();
        const bot = rt.stopSession(sessionId);
        if (!bot) throw new BridgeError(404, "not_found", `session ${sessionId} not found`);
        const session = rt.listSessions().find((s) => s.id === sessionId);
        if (session) return session;
        return {
          id: bot.session_id,
          kind: "main",
          title: bot.name,
          state: "stopped",
          model: bot.model || "claude-sonnet-5-5",
          started_at: bot.created_at,
          last_activity_at: bot.last_activity_at ?? bot.updated_at,
          exchanges: 0,
          children: 0,
          current: false,
          default: false,
          archived: false,
          root_agent_id: `agt_${bot.id}`,
          can_message: true,
          needs_you: bot.needs_you,
          pending_approvals: bot.pending_approvals,
          pending_inputs: bot.pending_inputs,
        };
      }
      return base.stopSession(id, sessionId);
    },
    listFiles: async (id, folder, path, opts) =>
      id === HOST_PROJECT_ID ? (await delay(), rt.listFiles(folder, path)) : base.listFiles(id, folder, path, opts),
    readFile: async (id, folder, path, opts) => (id === HOST_PROJECT_ID ? (await delay(), rt.readFile(folder, path)) : base.readFile(id, folder, path, opts)),
    writeFile: async (id, input) => (id === HOST_PROJECT_ID ? (await delay(), rt.writeFile(input)) : base.writeFile(id, input)),
    searchProjectFiles: async (id, params) => {
      if (id === HOST_PROJECT_ID) {
        await delay();
        return rt.searchFiles(params);
      }
      return base.searchProjectFiles ? base.searchProjectFiles(id, params) : [];
    },
    listLanguageServers: async (id) => (id === HOST_PROJECT_ID ? (await delay(), []) : base.listLanguageServers(id)),
    listSide: async (id) => (id === HOST_PROJECT_ID ? (await delay(), []) : base.listSide(id)),
    clearSide: async (id) => (id === HOST_PROJECT_ID ? (await delay(), undefined) : base.clearSide(id)),
    getContext: async (id, agentId) => (id === HOST_PROJECT_ID ? (await delay(), rt.getContext(agentId)) : base.getContext(id, agentId)),
    getContextOverview: async (id) => {
      if (id === HOST_PROJECT_ID) {
        await delay();
        return rt.getContext();
      }
      return base.getContextOverview ? base.getContextOverview(id) : base.getContext(id);
    },
    getQueue: async (id) => {
      if (id === HOST_PROJECT_ID) {
        await delay();
        return { paused: false, messages: [] };
      }
      return base.getQueue ? base.getQueue(id) : { paused: false, messages: [] };
    },
    removeQueued: async (id, qid) => {
      if (id === HOST_PROJECT_ID) return;
      if (base.removeQueued) return base.removeQueued(id, qid);
    },
    clearQueue: async (id) => {
      if (id === HOST_PROJECT_ID) return;
      if (base.clearQueue) return base.clearQueue(id);
    },
    resumeQueue: async (id) => {
      if (id === HOST_PROJECT_ID) return;
      if (base.resumeQueue) return base.resumeQueue(id);
    },
    sendQueuedNow: async (id, qid, opts) => {
      if (id === HOST_PROJECT_ID) return;
      if (base.sendQueuedNow) return base.sendQueuedNow(id, qid, opts);
    },
    steerQueued: async (id, qid) => {
      if (id === HOST_PROJECT_ID) return { steered: false };
      if (base.steerQueued) return base.steerQueued(id, qid);
      return { steered: false };
    },
    listChanges: async (id, turnId) => {
      if (id === HOST_PROJECT_ID) {
        await delay();
        return [];
      }
      return base.listChanges ? base.listChanges(id, turnId) : [];
    },
    listApprovals: async (id, opts) => {
      if (id === HOST_PROJECT_ID) {
        await delay();
        return rt.listApprovals(opts?.sessionId);
      }
      return base.listApprovals ? base.listApprovals(id, opts) : [];
    },
    resolveApproval: async (id, approvalId, answer) => {
      if (id === HOST_PROJECT_ID) {
        await delay();
        rt.resolveApproval(approvalId, answer);
        return;
      }
      if (base.resolveApproval) return base.resolveApproval(id, approvalId, answer);
    },
    listInputs: async (id, opts) => {
      if (id === HOST_PROJECT_ID) {
        await delay();
        return rt.listInputs(opts?.sessionId);
      }
      return base.listInputs ? base.listInputs(id, opts) : [];
    },
    submitInput: async (id, inputId, answer) => {
      if (id === HOST_PROJECT_ID) {
        await delay();
        rt.submitInput(inputId, answer);
        return;
      }
      if (base.submitInput) return base.submitInput(id, inputId, answer);
    },
    listBranches: async (id, params) => {
      if (id === HOST_PROJECT_ID) {
        await delay();
        return { workspace: params?.workspace ?? "shared", running_sessions: 0, repos: [] };
      }
      if (base.listBranches) return base.listBranches(id, params);
      return { workspace: params?.workspace ?? "shared", running_sessions: 0, repos: [] };
    },
    listCommandRuns: async (id, opts) => {
      if (id === HOST_PROJECT_ID) {
        await delay();
        return [];
      }
      return base.listCommandRuns ? base.listCommandRuns(id, opts) : [];
    },
    listWorkerProcesses: async (id) => {
      if (id === HOST_PROJECT_ID) {
        await delay();
        return [];
      }
      return base.listWorkerProcesses ? base.listWorkerProcesses(id) : [];
    },
    getSlashCommands: async (id) => {
      if (id === HOST_PROJECT_ID) {
        await delay();
        return { octo: [], agent: null };
      }
      return base.getSlashCommands ? base.getSlashCommands(id) : { octo: [], agent: null };
    },
    subscribe: (id, handlers) => (id === HOST_PROJECT_ID ? rt.subscribeProject(handlers) : base.subscribe(id, handlers)),
  };
}
