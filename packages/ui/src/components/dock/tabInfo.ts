import { File, type LucideIcon } from "lucide-react";
import { currentTitle } from "../../lib/sessions/current";
import { roleText } from "../../lib/orchestrator";
import { GLYPH } from "../primitives/glyphs";
import { sessionRoot, type BotAvatarColor, type BotAvatarIcon, type ProjectSession, type ProjectState } from "@octo/agent-client";
import type { OpenFile } from "../../state/code";
import { middleTruncate } from "../../lib/format";
import { fileIcon } from "../primitives/fileIcons";
import { parseTab, type BotTabSection, type TabId, type ToolTab } from "../../state/workspace/layout";
import { TOOL_PURPOSE } from "../../lib/toolPurpose";
import { type FileKey, splitKey } from "../../lib/files";
import type { GlyphState } from "../../lib/stateGlyph";
import { terminalTabName } from "../../state/terminalTabs";
import { findBotTabBySession, getBotSectionMeta, getBotTabState, type BotTabEntry } from "../../state/botTabs";
import { getPluginPanel } from "../../state/pluginTabs";

export type TabInfo = {
  /** Shown on the tab (long file names are shortened in the middle). */
  label: string;
  /** Dim second part after the label ("Project / what this conversation is about", decision 67). */
  detail?: string;
  /** Full name: the tab's accessible name. */
  name?: string;
  /** Tooltip: the full name (path for files, role and title for agents). */
  title: string;
  icon: LucideIcon;
  /** Trailing state: unsaved edits (grey dot); "running" is kept for the screen-reader suffix. */
  status: "running" | "modified" | null;
  /** Decision 29: an Orchestrator / Agent tab shows its state ring in place of the kind icon while not idle. */
  glyph: GlyphState | null;
  /** Optional Grok-style bot avatar rendered in the tab's leading slot. */
  avatar?: { icon: BotAvatarIcon; color: BotAvatarColor; glyph: GlyphState | null };
  /** Pending code comments on this file. */
  comments: number;
};

/** The tooltip of a tool tab is its name and its purpose (one source with the panels' (i) and the palette: `lib/toolPurpose`). */
const tool = (label: string, icon: LucideIcon, purpose: string) => ({ label, icon, title: `${label}: ${purpose}` });

const TOOLS: Record<ToolTab, { label: string; icon: LucideIcon; title: string }> = {
  sessions: tool("Sessions", GLYPH.sessions, TOOL_PURPOSE.sessions),
  agents: tool("Agents", GLYPH.agents, TOOL_PURPOSE.agents),
  notes: tool("Notes", GLYPH.notes, TOOL_PURPOSE.notes),
  files: tool("Files", GLYPH.files, TOOL_PURPOSE.files),
  browser: tool("Browser", GLYPH.browser, TOOL_PURPOSE.browser),
  terminal: tool("Terminal", GLYPH.terminal, TOOL_PURPOSE.terminal),
  processes: tool("Processes", GLYPH.processes, TOOL_PURPOSE.processes),
  details: tool("Details", GLYPH.details, TOOL_PURPOSE.details),
  usage: tool("Usage", GLYPH.usage, TOOL_PURPOSE.usage),
  changes: tool("Changes", GLYPH.changes, TOOL_PURPOSE.changes),
  plans: tool("Plans", GLYPH.plan, TOOL_PURPOSE.plans),
  memory: tool("Memory", GLYPH.memory, TOOL_PURPOSE.memory),
  review: tool("Review", GLYPH.review, TOOL_PURPOSE.review),
  side: tool("Side question", GLYPH.side, TOOL_PURPOSE.side),
};

function firstWords(text: string, n = 6): string {
  const words = text.trim().split(/\s+/).filter(Boolean);
  return words.length > n ? `${words.slice(0, n).join(" ")}…` : words.join(" ");
}

function browserTabInfo(b?: { url: string; title: string; pins: number }): TabInfo {
  const clean = b?.title.trim() ?? "";
  const url = b?.url ?? "";
  let host = "";
  try {
    if (url) host = new URL(url).host;
  } catch {
    host = url.trim();
  }
  const label = clean || host || "Browser";
  const detail = clean && host ? host : undefined;
  const full = clean ? (url ? `${clean} — ${url}` : clean) : host ? url : TOOL_PURPOSE.browser;
  return {
    label,
    ...(detail ? { detail } : {}),
    name: full,
    title: `Browser: ${full}`,
    icon: GLYPH.browser,
    status: null,
    glyph: null,
    comments: b?.pins ?? 0,
  };
}

function terminalTabInfo(t?: { shell: string; folder: string; title: string; ordinal?: number }): TabInfo {
  const shell = t?.shell.trim() || "Terminal";
  const folder = t?.folder.trim() ?? "";
  const custom = t?.title.trim() ?? "";
  // Item 15: a second tab of the same name carries its number ("zsh · proj 2"), in the tab, its tooltip and the palette.
  const n = t?.ordinal ? ` ${t.ordinal}` : "";
  const label = custom ? `${custom}${n}` : shell + (folder ? "" : n);
  const detail = !custom && folder ? `${folder}${n}` : undefined;
  const full = terminalTabName(t) + n;
  return {
    label,
    ...(detail ? { detail } : {}),
    name: full,
    title: `Terminal: ${full}`,
    icon: GLYPH.terminal,
    status: null,
    glyph: null,
    comments: 0,
  };
}

type ConversationCtx = {
  state: ProjectState;
  projectName?: string | undefined;
  orchestratorId: string | undefined;
  projectsInTabs?: number;
  sessionById?: ReadonlyMap<string, ProjectSession>;
};

/**
 * Owner decision F2 (2026-11-18, revises 63/67): the conversation tab drops its "Project /" prefix while every tab of the
 * workspace belongs to one project (the tab says what it is about); with tabs of two or more projects it keeps the project
 * as the label and the topic dim. Without a topic the label is the project. `name` (the tooltip, the palette) stays whole.
 * Prose titles stay untruncated here so `Tab`'s CSS `truncate` draws at most one trailing ellipsis (no mid-string `…` + CSS `…`).
 */
export function conversationLabel(project: string, topic: string, projectsInTabs: number): { label: string; detail?: string } {
  if (!topic || topic === project) return { label: project };
  return projectsInTabs > 1 ? { label: project, detail: topic } : { label: topic };
}

function botTabInfo(entry: BotTabEntry | undefined, section?: BotTabSection): TabInfo {
  const name = entry?.name.trim() || "Bot";
  if (section) {
    const meta = getBotSectionMeta(section);
    const label = meta?.label ?? section[0]!.toUpperCase() + section.slice(1);
    return {
      label,
      detail: name,
      name: `${label} / ${name}`,
      title: meta ? `${name} — ${label}: ${meta.purpose}` : `${name} — ${label}`,
      icon: meta?.icon ?? GLYPH.settings,
      status: null,
      glyph: null,
      comments: 0,
    };
  }
  const working = entry?.state === "working";
  const glyph = entry && entry.glyph !== "idle" ? entry.glyph : null;
  return {
    label: name,
    name,
    title: `Bot: ${name}`,
    icon: GLYPH.chat,
    status: working ? "running" : null,
    glyph,
    ...(entry ? { avatar: { icon: entry.avatarIcon, color: entry.avatarColor, glyph } } : {}),
    comments: 0,
  };
}

/** A session's tab glyph, in the sidebar's order (`sessionGlyph`); the root agent's status can be newer than the session's. */
function sessionTabGlyph(s: ProjectSession | undefined, rootStatus?: string): GlyphState | null {
  if (s?.state === "waiting" || s?.needs_you === true) return "needs";
  if (s?.state === "failed" || rootStatus === "failed") return "failed";
  if (s?.state === "working" || rootStatus === "running") return "working";
  return s?.state === "queued" || s?.state === "stopped" ? s.state : null;
}

/** A conversation tab: Chat, or a main session's own tab (decision 96). */
function conversationInfo(ctx: ConversationCtx, sessionId: string | null): TabInfo {
  const effectiveSid = sessionId ?? ctx.state.sessions.defaultId;
  const bot = effectiveSid ? findBotTabBySession(effectiveSid) : undefined;
  if (bot) return botTabInfo(bot);
  const root = (sessionId !== null ? sessionRoot(ctx.state, sessionId) : "") || (sessionId === ctx.state.sessions.defaultId ? ctx.orchestratorId : undefined);
  const status = root ? ctx.state.agents[root]?.status : undefined;
  const running = status === "running";
  const name = ctx.projectName || "Session";
  // The session's title (project sessions), else its root's own.
  const own = root ? (ctx.state.agents[root]?.title?.trim() ?? "") : "";
  const topic = currentTitle(ctx.state.sessions.list, sessionId, own).trim();
  const s = sessionId !== null ? (ctx.sessionById ? ctx.sessionById.get(sessionId) : ctx.state.sessions.list.find((x) => x.id === sessionId)) : undefined;
  // A workspace holds one project's tabs today, so the prefix goes; a caller with tabs of several projects passes the count.
  const shown = conversationLabel(name, topic, ctx.projectsInTabs ?? 1);
  return {
    ...shown,
    name: topic && topic !== name ? `${name} / ${topic}` : name,
    title: `${name}: the project's session${topic ? ` — ${topic}` : ""}`,
    icon: GLYPH.chat,
    status: running ? "running" : null,
    glyph: sessionTabGlyph(s, status),
    comments: 0,
  };
}

/** The tool tabs as the "+" picker lists them (decision 25), in that order. */
export const TOOL_TABS = TOOLS;

export function tabInfo(
  tab: TabId,
  ctx: {
    state: ProjectState;
    projectName?: string | undefined;
    orchestratorId: string | undefined;
    /** Decision 96: the main session the conversation tab (Chat) shows; null: the default one. */
    chatSessionId?: string | null;
    /** How many projects the workspace's tabs belong to (decision F2); one when not given. */
    projectsInTabs?: number;
    /** Pre-indexed session map for O(1) lookup across strips with many tabs and sessions. */
    sessionById?: ReadonlyMap<string, ProjectSession>;
    file(key: FileKey): OpenFile | undefined;
    comments(key: FileKey): number;
    /** The state of a project command's latest run (decision 68). */
    runStatus(name: string): "running" | "failed" | null;
    /** Browser tab metadata (URL, document title, pending Design Mode pin count). */
    browser?(browserId: string): { url: string; title: string; pins: number } | undefined;
    /** Terminal tab metadata (shell name, folder label, optional title). */
    terminal?(terminalId: string): { shell: string; folder: string; title: string; ordinal?: number } | undefined;
    /** Plan tab metadata (cached plan and derived title). */
    plan?(planId: string): { title: string; plan: { status: string } } | undefined;
    /** Whether the focused chat session currently has a pending plan awaiting approval. */
    hasPendingPlan?: boolean;
    /** Bot tab metadata (cached name and live state). */
    bot?(botId: string): BotTabEntry | undefined;
    /** Plugin dock panel metadata (cached title and optional icon). */
    plugin?(pluginId: string, viewId: string): { title: string; icon?: string | undefined } | undefined;
  },
): TabInfo {
  const ref = parseTab(tab);
  if (!ref) return { label: tab, title: tab, icon: File, status: null, glyph: null, comments: 0 };
  if (ref.kind === "chat") return conversationInfo(ctx, ctx.chatSessionId ?? ctx.state.sessions.defaultId);
  if (ref.kind === "tool") {
    if (ref.tool === "browser") {
      const b = ctx.browser?.("default");
      if (b && (b.url || b.title || b.pins > 0)) return browserTabInfo(b);
    }
    if (ref.tool === "terminal") {
      const t = ctx.terminal?.("default");
      if (t && (t.shell || t.folder || t.title)) return terminalTabInfo(t);
    }
    if (ref.tool === "plans" && ctx.hasPendingPlan) {
      return { ...TOOLS.plans, status: null, glyph: "needs", comments: 0 };
    }
    return { ...TOOLS[ref.tool], status: null, glyph: null, comments: 0 };
  }
  if (ref.kind === "browser") return browserTabInfo(ctx.browser?.(ref.browserId));
  if (ref.kind === "terminal") return terminalTabInfo(ctx.terminal?.(ref.terminalId));
  if (ref.kind === "agent") {
    const agent = ctx.state.agents[ref.agentId];
    // Owner decision F4 (2026-11-18, revises 63): a sub-agent's tab is the agent's label ("Dependency auditor", never its
    // id); its task is in the agent's header and the tooltip.
    const label = roleText(agent?.role);
    const task = agent?.title || firstWords(agent?.task ?? "");
    return {
      label,
      name: label,
      title: task ? `${label}: ${task}` : label,
      icon: GLYPH.agent,
      status: agent?.status === "running" ? "running" : null,
      glyph: agent?.status === "running" ? "working" : agent?.status === "failed" ? "failed" : null,
      comments: 0,
    };
  }
  if (ref.kind === "session") {
    const s = ctx.sessionById ? ctx.sessionById.get(ref.sessionId) : ctx.state.sessions.list.find((x) => x.id === ref.sessionId);
    if (s?.kind === "agent") {
      const title = s.title.trim() || "Session";
      const working = s.state === "working" || s.state === "waiting";
      return {
        label: title,
        name: title,
        title: `Agent session: ${title}`,
        icon: GLYPH.sessions,
        status: working ? "running" : null,
        glyph: sessionTabGlyph(s),
        comments: 0,
      };
    }
    const root = sessionRoot(ctx.state, ref.sessionId);
    const status = root ? ctx.state.agents[root]?.status : undefined;
    const running = status === "running" || s?.state === "working";
    const own = root ? (ctx.state.agents[root]?.title?.trim() ?? "") : "";
    const topic = currentTitle(ctx.state.sessions.list, ref.sessionId, own).trim() || "New session";
    const projectLabel = ctx.projectName || "Session";
    return {
      label: topic,
      name: topic,
      title: `${projectLabel}: ${topic}`,
      icon: GLYPH.chat,
      status: running ? "running" : null,
      glyph: sessionTabGlyph(s, status),
      comments: 0,
    };
  }
  if (ref.kind === "run") {
    const status = ctx.runStatus(ref.name);
    const label = `Run: ${ref.name}`;
    return {
      label,
      title: label,
      icon: GLYPH.run,
      status: status === "running" ? "running" : null,
      glyph: status === "running" ? "working" : status,
      comments: 0,
    };
  }
  if (ref.kind === "plan") {
    const entry = ctx.plan?.(ref.planId);
    const title = entry?.title || "Plan";
    return {
      label: title,
      name: title,
      title: entry?.plan.status === "approved" ? `${title} (approved)` : title,
      icon: GLYPH.plan,
      status: null,
      glyph: entry?.plan.status === "pending" ? "needs" : null,
      comments: 0,
    };
  }
  if (ref.kind === "bot") {
    return botTabInfo(ctx.bot?.(ref.botId) ?? getBotTabState(ref.botId), ref.section);
  }
  if (ref.kind === "plugin") {
    const panel = ctx.plugin?.(ref.pluginId, ref.viewId) ?? getPluginPanel(ref.pluginId, ref.viewId);
    const title = panel?.title || ref.viewId;
    return {
      label: title,
      name: title,
      title: `${title} (${ref.pluginId})`,
      icon: GLYPH.plugin,
      status: null,
      glyph: null,
      comments: 0,
    };
  }
  const f = ctx.file(ref.key);
  const { folder, path } = splitKey(ref.key);
  const name = f?.name ?? path.slice(path.lastIndexOf("/") + 1);
  return {
    // Long names lose their middle, so the extension (and path tail) stay readable.
    label: middleTruncate(name, 22),
    name,
    title: middleTruncate(`${folder}/${path}`, 96),
    icon: fileIcon(name),
    status: f?.modified ? "modified" : null,
    glyph: null,
    comments: ctx.comments(ref.key),
  };
}
