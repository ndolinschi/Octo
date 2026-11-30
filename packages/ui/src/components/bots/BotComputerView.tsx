import type { Bot, BotComputerStatus, BotHandoffStatus, BotRoutineRun, BotRoutineRunStatus } from "@octo/agent-client";
import { Activity, ArrowUpRight, Check, Copy, FileText, Folder, FolderGit2, Globe, HardDrive, Monitor, Power, ShieldCheck, Trash2 } from "lucide-react";
import { useState, type ReactElement } from "react";
import { cn } from "../../lib/cn";
import { CLOCK_MINUTE_MS } from "../../lib/constants";
import { errorMessage, timeAgo } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import { useCopy } from "../../lib/hooksMore";
import { navigate } from "../../lib/route";
import { useApp } from "../../state/app";
import { useBots } from "../../state/bots";
import { useOptionalWorkspace } from "../../state/workspace/WorkspaceProvider";
import { BotAvatar } from "../primitives/BotAvatar";
import { Button } from "../primitives/Button";
import { Card } from "../primitives/Card";
import { Dialog } from "../primitives/Dialog";
import { Glyph } from "../primitives/Glyph";
import { IconButton } from "../primitives/IconButton";
import { ListRow } from "../primitives/ListRow";
import { Notice } from "../primitives/Notice";
import { SectionHeader } from "../primitives/SectionHeader";
import { Segmented } from "../primitives/Segmented";
import { Spinner } from "../primitives/Status";
import { formatByteSize } from "./libraryGroups";

export type BotComputerViewProps = {
  bot: Bot;
  computer: BotComputerStatus | null;
  onClose(): void;
};

type ComputerTab = "workspace" | "activity" | "browser";

const COMPUTER_TABS = [
  { id: "workspace", label: "Workspace" },
  { id: "activity", label: "Activity & Processes" },
  { id: "browser", label: "Browser & Control" },
] as const;

const RUN_DOT: Record<BotRoutineRunStatus, string> = {
  succeeded: "bg-ok",
  failed: "bg-err",
  running: "bg-accent",
  queued: "bg-fg-3",
  skipped_rate_limit: "bg-warn",
};

const HANDOFF_DOT: Record<BotHandoffStatus, string> = {
  completed: "bg-ok",
  failed: "bg-err",
  running: "bg-accent",
  pending: "bg-warn",
};

function backendLabel(kind: string | undefined): string {
  if (!kind || kind === "local_workspace") return "Local harness workspace";
  return kind.replace(/[_-]+/g, " ").replace(/^\w/, (c) => c.toUpperCase());
}

function stateBadgeMeta(computer: BotComputerStatus | null): { label: string; dot: string; tone: string; waking: boolean } {
  if (!computer) return { label: "Idle", dot: "bg-fg-3", tone: "text-fg-2", waking: false };
  switch (computer.state) {
    case "waking":
      return { label: "Waking up…", dot: "bg-accent", tone: "text-accent", waking: true };
    case "active":
      return { label: "Active", dot: "bg-ok", tone: "text-ok", waking: false };
    case "error":
      return { label: "Error", dot: "bg-err", tone: "text-err", waking: false };
    case "idle":
      return { label: "Idle", dot: "bg-fg-3", tone: "text-fg-2", waking: false };
  }
}

/** Wide modal sheet giving a live view of the shared Bot computer: workspace layout, processes, and browser control. */
export function BotComputerView(props: BotComputerViewProps): ReactElement {
  const { bot, computer, onClose } = props;
  const { projects } = useApp();
  const bots = useBots();
  const ws = useOptionalWorkspace();
  const now = useNow(true, CLOCK_MINUTE_MS);

  const [tab, setTab] = useState<ComputerTab>("workspace");
  const [waking, setWaking] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pathCopied, copyPath] = useCopy();

  const statusMeta = stateBadgeMeta(computer);
  const workspacePath = computer?.workspace_path ?? "";
  const diskText = formatByteSize(computer?.disk_used_bytes ?? 0);

  const projectMap = new Map((projects ?? []).map((p) => [p.id, p]));
  const linkedProjects = bot.linked_projects.map((id) => {
    const found = projectMap.get(id);
    const subtitle = found?.description || (found ? `${found.folder_count} ${found.folder_count === 1 ? "folder" : "folders"}` : "");
    return { id, name: found?.name ?? id, subtitle };
  });

  const library = (bots.state.libraryByBot[bot.id] ?? []).slice(0, 6);
  const botMap = new Map(bots.state.bots.map((b) => [b.id, b]));

  const activeBotIds = new Set(computer?.active_bots ?? []);
  const activeBots = bots.state.bots.filter((b) => activeBotIds.has(b.id) || b.state === "working" || b.state === "queued");

  const botRoutines = bots.state.routinesByBot[bot.id] ?? [];
  const recentRuns: BotRoutineRun[] = botRoutines
    .flatMap((r) => bots.state.runsByRoutine[r.id] ?? [])
    .sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at))
    .slice(0, 8);
  const recentHandoffs = (bots.state.handoffsByBot[bot.id] ?? []).slice(0, 6);

  const handleWake = async () => {
    setWaking(true);
    setError(null);
    setActionNotice(null);
    try {
      await bots.wakeComputer();
      setActionNotice("Shared computer workspace is ready.");
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setWaking(false);
    }
  };

  const handleCleanTemp = async () => {
    setCleaning(true);
    setError(null);
    setActionNotice(null);
    try {
      await bots.resetComputerTemp();
      setActionNotice("Temporary scratch files cleared.");
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setCleaning(false);
    }
  };

  const openLinkedProject = (projectId: string) => {
    navigate(projectId);
    onClose();
  };

  const openCurrentBrowser = () => {
    ws?.openTool("browser");
    onClose();
  };

  return (
    <Dialog
      title="Bot's computer"
      description={`${backendLabel(computer?.backend_kind)} · shared with ${bot.name}`}
      width="xl"
      onClose={onClose}
      nav={<Segmented<ComputerTab> label="Computer sections" size="sm" options={COMPUTER_TABS} value={tab} onChange={setTab} />}
    >
      <div data-bot-computer-view className="flex flex-col gap-4">
        <Card surface="raised" padding="md">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="inline-flex h-ctl-xs shrink-0 items-center gap-1.5 rounded-full bg-panel px-2.5 text-xs font-medium">
                {statusMeta.waking ? <Spinner size="xs" className="text-accent" /> : <span aria-hidden className={cn("size-2 rounded-full", statusMeta.dot)} />}
                <span className={statusMeta.tone}>{statusMeta.label}</span>
              </span>
              <span className="inline-flex h-ctl-xs items-center gap-1.5 rounded-full bg-panel px-2.5 text-xs text-fg-2">
                <Glyph icon={Monitor} size={12} className="text-fg-3" />
                {backendLabel(computer?.backend_kind)}
              </span>
              <span className="inline-flex h-ctl-xs items-center gap-1.5 rounded-full bg-panel px-2.5 text-xs text-fg-2 tabular-nums">
                <Glyph icon={HardDrive} size={12} className="text-fg-3" />
                {diskText}
              </span>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <Button variant="secondary" size="xs" icon={Power} loading={waking} onClick={() => void handleWake()}>
                Wake computer
              </Button>
              <Button variant="quiet" size="xs" icon={Trash2} loading={cleaning} onClick={() => void handleCleanTemp()}>
                Clean temp
              </Button>
            </div>
          </div>

          {workspacePath && (
            <div className="octo-code-surface mt-3 flex min-h-ctl-sm min-w-0 items-center gap-2 py-0.5 pr-0.5 pl-2.5">
              <code className="min-w-0 flex-1 truncate font-mono text-xs text-fg-2" title={workspacePath}>
                {workspacePath}
              </code>
              <IconButton
                icon={pathCopied ? Check : Copy}
                size="xs"
                label={pathCopied ? "Copied" : "Copy workspace path"}
                onClick={() => copyPath(workspacePath)}
              />
            </div>
          )}
        </Card>

        {(error || computer?.error) && (
          <Notice tone="error" form="line">
            {error ?? computer?.error}
          </Notice>
        )}

        {actionNotice && (
          <Notice tone="success" form="line">
            {actionNotice}
          </Notice>
        )}

        {tab === "workspace" && (
          <div className="flex flex-col gap-4">
            <section className="flex flex-col gap-1">
              <SectionHeader as="h3">Shared workspace layout</SectionHeader>
              <Card surface="raised" padding="none">
                <div className="flex flex-col divide-y divide-line">
                  <ListRow
                    size="md"
                    leading={<Glyph icon={Folder} size={14} className="text-accent" />}
                    title={<span className="font-mono text-xs">shared/</span>}
                    description="Cross-bot handoff briefs, shared references, and workspace notes"
                    meta="Read / Write"
                  />
                  <ListRow
                    size="md"
                    leading={<Glyph icon={Folder} size={14} className="text-fg-2" />}
                    title={<span className="font-mono text-xs">{`bots/${bot.slug}/`}</span>}
                    description={`${bot.name}'s private working directory and saved Library artifacts`}
                    meta={bot.role === "hub" ? "Hub" : "Spoke"}
                  />
                  <ListRow
                    size="md"
                    leading={<Glyph icon={Folder} size={14} className="text-fg-3" />}
                    title={<span className="font-mono text-xs">tmp/</span>}
                    description="Ephemeral scratch outputs cleared when you run Clean temp"
                    meta="Scratch"
                  />
                </div>
              </Card>
            </section>

            <section className="flex flex-col gap-1">
              <SectionHeader as="h3" aside={<span className="text-xs text-fg-3 tabular-nums">{linkedProjects.length}</span>}>
                Linked Octo projects
              </SectionHeader>
              {linkedProjects.length === 0 ? (
                <Card surface="raised" padding="md">
                  <p className="text-xs text-fg-3">No Octo projects are linked to {bot.name} yet.</p>
                </Card>
              ) : (
                <Card surface="raised" padding="none">
                  <div className="flex flex-col divide-y divide-line">
                    {linkedProjects.map((project) => (
                      <ListRow
                        key={project.id}
                        size="md"
                        leading={<Glyph icon={FolderGit2} size={14} className="text-fg-2" />}
                        title={project.name}
                        {...(project.subtitle ? { description: project.subtitle } : {})}
                        trailingShown
                        trailing={
                          <Button variant="quiet" size="xs" iconEnd={ArrowUpRight} onClick={() => openLinkedProject(project.id)}>
                            Open
                          </Button>
                        }
                      />
                    ))}
                  </div>
                </Card>
              )}
            </section>

            <section className="flex flex-col gap-1">
              <SectionHeader as="h3" aside={<span className="text-xs text-fg-3 tabular-nums">{library.length}</span>}>
                Recent workspace files
              </SectionHeader>
              {library.length === 0 ? (
                <Card surface="raised" padding="md">
                  <p className="text-xs text-fg-3">No files recorded in {bot.name}&apos;s Library yet.</p>
                </Card>
              ) : (
                <Card surface="raised" padding="none">
                  <div className="flex flex-col divide-y divide-line">
                    {library.map((item) => (
                      <ListRow
                        key={item.id}
                        size="md"
                        leading={<Glyph icon={FileText} size={14} className="text-fg-3" />}
                        title={item.title}
                        description={item.path_or_url}
                        meta={`${item.size_bytes > 0 ? `${formatByteSize(item.size_bytes)} · ` : ""}${timeAgo(item.created_at, now)}`}
                      />
                    ))}
                  </div>
                </Card>
              )}
            </section>
          </div>
        )}

        {tab === "activity" && (
          <div className="flex flex-col gap-4">
            <div className="grid grid-cols-3 gap-2">
              <Card surface="raised" padding="md">
                <p className="text-xs text-fg-3">Active bots</p>
                <p className="mt-1 text-heading text-fg tabular-nums">{activeBots.length}</p>
              </Card>
              <Card surface="raised" padding="md">
                <p className="text-xs text-fg-3">Active processes</p>
                <p className="mt-1 text-heading text-fg tabular-nums">{computer?.active_procs ?? 0}</p>
              </Card>
              <Card surface="raised" padding="md">
                <p className="text-xs text-fg-3">Last active</p>
                <p className="mt-1 truncate text-heading text-fg">{computer?.last_active_at ? timeAgo(computer.last_active_at, now) : "—"}</p>
              </Card>
            </div>

            <section className="flex flex-col gap-1">
              <SectionHeader as="h3">Active bots</SectionHeader>
              {activeBots.length === 0 ? (
                <Card surface="raised" padding="md">
                  <p className="text-xs text-fg-3">No bots are actively executing processes right now.</p>
                </Card>
              ) : (
                <Card surface="raised" padding="none">
                  <div className="flex flex-col divide-y divide-line">
                    {activeBots.map((b) => (
                      <ListRow
                        key={b.id}
                        size="md"
                        leading={<BotAvatar icon={b.avatar_icon} color={b.avatar_color} role={b.role} size="sm" />}
                        title={b.name}
                        description={b.last_message || b.charter}
                        meta={b.state}
                      />
                    ))}
                  </div>
                </Card>
              )}
            </section>

            <section className="flex flex-col gap-1">
              <SectionHeader as="h3">Recent routine runs</SectionHeader>
              {recentRuns.length === 0 ? (
                <Card surface="raised" padding="md">
                  <p className="text-xs text-fg-3">No recent routine runs for {bot.name}.</p>
                </Card>
              ) : (
                <Card surface="raised" padding="none">
                  <div className="flex flex-col divide-y divide-line">
                    {recentRuns.map((run) => (
                      <ListRow
                        key={run.id}
                        size="md"
                        leading={<span aria-hidden className={cn("size-2 rounded-full", RUN_DOT[run.status])} />}
                        title={run.routine_name || run.routine_id}
                        description={run.error || run.summary || run.trigger_source}
                        meta={timeAgo(run.started_at, now)}
                      />
                    ))}
                  </div>
                </Card>
              )}
            </section>

            <section className="flex flex-col gap-1">
              <SectionHeader as="h3">Recent handoffs</SectionHeader>
              {recentHandoffs.length === 0 ? (
                <Card surface="raised" padding="md">
                  <p className="text-xs text-fg-3">No handoffs involving {bot.name} yet.</p>
                </Card>
              ) : (
                <Card surface="raised" padding="none">
                  <div className="flex flex-col divide-y divide-line">
                    {recentHandoffs.map((h) => {
                      const fromName = h.from_bot_name ?? botMap.get(h.from_bot_id)?.name ?? h.from_bot_id;
                      const toName = h.to_bot_name ?? botMap.get(h.to_bot_id)?.name ?? h.to_bot_id;
                      return (
                        <ListRow
                          key={h.id}
                          size="md"
                          leading={<span aria-hidden className={cn("size-2 rounded-full", HANDOFF_DOT[h.status])} />}
                          title={h.title}
                          description={`${fromName} → ${toName}`}
                          meta={timeAgo(h.updated_at, now)}
                        />
                      );
                    })}
                  </div>
                </Card>
              )}
            </section>
          </div>
        )}

        {tab === "browser" && (
          <div className="flex flex-col gap-4">
            <Card surface="raised" padding="lg">
              <div className="flex items-start gap-3">
                <span className="grid size-8 shrink-0 place-items-center rounded-md bg-panel text-accent">
                  <Glyph icon={Globe} size={16} />
                </span>
                <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                  <h3 className="text-heading text-fg">Loopback browser proxy &amp; Take control</h3>
                  <p className="text-sm leading-relaxed text-fg-2">
                    Bots inspect dev servers and preview pages through Octo&apos;s loopback <code className="font-mono text-xs text-fg">browserproxy</code>.
                    When a bot pauses on a sign-in screen, approval check, or interactive preview, open the linked project&apos;s Browser tab to take control
                    directly.
                  </p>
                  <div className="mt-1 flex flex-wrap items-center gap-3 text-xs text-fg-3">
                    <span className="inline-flex items-center gap-1.5">
                      <Glyph icon={ShieldCheck} size={14} className="text-ok" />
                      Loopback-isolated sessions
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                      <Glyph icon={Activity} size={14} className="text-fg-3" />
                      Policy: {bot.unattended_policy.replace(/_/g, " ")}
                    </span>
                  </div>
                </div>
              </div>
            </Card>

            <section className="flex flex-col gap-1">
              <SectionHeader as="h3">Open a Browser tab</SectionHeader>
              {ws?.toolEnabled("browser") && (
                <Card surface="raised" padding="none">
                  <ListRow
                    size="md"
                    leading={<Glyph icon={Globe} size={14} className="text-accent" />}
                    title="Current project Browser tab"
                    description="Switch directly to the Browser tool tab in the active workspace"
                    onClick={openCurrentBrowser}
                    trailingShown
                    trailing={<Glyph icon={ArrowUpRight} size={14} className="mr-1 text-fg-3" />}
                  />
                </Card>
              )}

              {linkedProjects.length > 0 ? (
                <Card surface="raised" padding="none">
                  <div className="flex flex-col divide-y divide-line">
                    {linkedProjects.map((project) => (
                      <ListRow
                        key={project.id}
                        size="md"
                        leading={<Glyph icon={FolderGit2} size={14} className="text-fg-2" />}
                        title={project.name}
                        description="Open project workspace to launch its Browser tab and take control"
                        onClick={() => openLinkedProject(project.id)}
                        trailingShown
                        trailing={
                          <Button variant="secondary" size="xs" iconEnd={ArrowUpRight} onClick={() => openLinkedProject(project.id)}>
                            Open project
                          </Button>
                        }
                      />
                    ))}
                  </div>
                </Card>
              ) : (
                !ws?.toolEnabled("browser") && (
                  <Card surface="raised" padding="md">
                    <p className="text-xs text-fg-3">Link an Octo project to {bot.name} in Settings to jump straight to its Browser tab.</p>
                  </Card>
                )
              )}
            </section>
          </div>
        )}
      </div>
    </Dialog>
  );
}
