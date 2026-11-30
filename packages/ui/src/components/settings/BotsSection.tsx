import type { Bot, BotComputerState, BotRole, BotSkill, BotUnattendedPolicy } from "@octo/agent-client";
import { ArrowUpRight, Pin, PinOff, Plus, Sparkles } from "lucide-react";
import { useId, useMemo, useState } from "react";
import { cn } from "../../lib/cn";
import { errorMessage } from "../../lib/format";
import { navigateToBot } from "../../lib/route";
import { useOptionalBots } from "../../state/bots";
import { BotAvatar } from "../primitives/BotAvatar";
import { Button } from "../primitives/Button";
import { IconButton } from "../primitives/IconButton";
import { Notice } from "../primitives/Notice";
import { Select, type SelectOption } from "../primitives/Select";
import { SkeletonList } from "../primitives/Skeleton";
import { Switch } from "../primitives/Switch";
import { BotEditorSheet } from "../shared/BotEditorSheet";
import { LoadErrorRow, SaveStatus, SELECT_W, SettingsGroup, SettingsRow } from "./parts";
import { SkillEditorDialog } from "./SkillEditorDialog";
import { useSave } from "./useSave";

const CONCURRENT_OPTIONS: readonly SelectOption[] = Array.from({ length: 8 }, (_, idx) => {
  const n = idx + 1;
  return { value: String(n), label: n === 1 ? "1 bot" : `${n} bots` };
});

const UNATTENDED_POLICY_OPTIONS: readonly SelectOption[] = [
  { value: "draft_only", label: "Draft & ask first", description: "Draft changes and ask before writing." },
  { value: "supervised", label: "Ask before writes", description: "Pause with an approval card for writes." },
  { value: "autopilot", label: "Autopilot judge", description: "Let the Autopilot judge evaluate steps." },
];

const COMMON_TIMEZONES = [
  "UTC",
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Los_Angeles",
  "Europe/London",
  "Europe/Berlin",
  "Europe/Paris",
  "Europe/Bucharest",
  "Asia/Tokyo",
  "Asia/Singapore",
  "Asia/Kolkata",
  "Australia/Sydney",
] as const;

function browserTimeZone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  } catch {
    return null;
  }
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"] as const;
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  const fixed = value >= 10 || idx === 0 ? Math.round(value).toString() : value.toFixed(1).replace(/\.0$/, "");
  return `${fixed} ${units[idx]}`;
}

function isUnattendedPolicy(value: string): value is BotUnattendedPolicy {
  return value === "draft_only" || value === "supervised" || value === "autopilot";
}

function routineSummary(bot: Bot): string {
  const routineText =
    bot.routine_count === 0
      ? "No routines"
      : bot.routine_count === 1
        ? `1 routine (${bot.active_routine_count} active)`
        : `${bot.routine_count} routines (${bot.active_routine_count} active)`;
  const parts = [routineText];
  if (bot.library_count > 0) {
    parts.push(bot.library_count === 1 ? "1 library item" : `${bot.library_count} library items`);
  }
  if (!bot.enabled) parts.push("Disabled");
  return parts.join(" · ");
}

function computerStatusMeta(state: BotComputerState | undefined): { label: string; dot: string } {
  switch (state) {
    case "active":
      return { label: "Active", dot: "bg-ok" };
    case "waking":
      return { label: "Waking", dot: "bg-warn" };
    case "error":
      return { label: "Error", dot: "bg-err" };
    case "idle":
    default:
      return { label: "Idle", dot: "bg-fg-3" };
  }
}

function scopeLabel(scope: string, bots: readonly Bot[]): string {
  const normalized = scope.trim().toLowerCase();
  if (normalized === "" || normalized === "all" || normalized === "global") return "All bots";
  if (normalized === "hub") return "Hub only";
  if (normalized === "spoke") return "Spokes only";
  const match = bots.find((b) => b.id.toLowerCase() === normalized || b.slug.toLowerCase() === normalized);
  return match ? match.name : scope;
}

/** Settings → Bots (`#/settings/bots`): Hub & delegation, bot roster, shared computer, and shared skills. */
export function BotsSection() {
  const bots = useOptionalBots();

  const [botSheet, setBotSheet] = useState<{ open: boolean; bot: Bot | null }>({ open: false, bot: null });
  const [skillDialog, setSkillDialog] = useState<{ open: boolean; skill: BotSkill | null }>({ open: false, skill: null });
  const [confirmDeleteSkillId, setConfirmDeleteSkillId] = useState<string | null>(null);
  const [bootstrapping, setBootstrapping] = useState(false);
  const [bootstrapError, setBootstrapError] = useState<string | null>(null);
  const [waking, setWaking] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [deletingSkillId, setDeletingSkillId] = useState<string | null>(null);
  const [rowError, setRowError] = useState<string | null>(null);

  const [hubSave, runHubSave] = useSave();
  const [delegationSave, runDelegationSave] = useSave();
  const [concurrentSave, runConcurrentSave] = useSave();
  const [timezoneSave, runTimezoneSave] = useSave();
  const [policySave, runPolicySave] = useSave();
  const [computerSave, runComputerSave] = useSave();

  const hubId = useId();
  const delegationId = useId();
  const concurrentId = useId();
  const timezoneId = useId();
  const policyId = useId();

  const localTz = useMemo(() => browserTimeZone(), []);
  const currentTimezone = bots?.state.settings?.timezone || "UTC";

  const timezoneOptions = useMemo<SelectOption[]>(() => {
    const seen = new Set<string>();
    const options: SelectOption[] = [];
    const add = (tz: string, label?: string, group?: string) => {
      if (!tz || seen.has(tz)) return;
      seen.add(tz);
      options.push({ value: tz, label: label ?? tz, ...(group ? { group } : {}) });
    };
    add("UTC", "UTC", "Recommended");
    if (localTz && localTz !== "UTC") {
      add(localTz, `${localTz} (local)`, "Recommended");
    }
    if (currentTimezone && !seen.has(currentTimezone)) {
      add(currentTimezone, currentTimezone, "Current");
    }
    for (const tz of COMMON_TIMEZONES) {
      add(tz, tz, "Common timezones");
    }
    return options;
  }, [currentTimezone, localTz]);

  if (!bots?.available) {
    return (
      <div data-bots-settings className="flex flex-col gap-6">
        <Notice tone="info" form="block" title="Bots require a harness with Bots support">
          This connection does not expose the Bots API. Upgrade or restart Octo&apos;s local service to manage always-on Hub and Spoke bots.
        </Notice>
      </div>
    );
  }

  if (bots.loading && bots.state.bots.length === 0 && !bots.state.settings) {
    return (
      <div data-bots-settings className="flex flex-col gap-6">
        <SettingsGroup label="Bots">
          <SkeletonList count={3} size="lg" twoLine />
        </SettingsGroup>
      </div>
    );
  }

  if (bots.error && bots.state.bots.length === 0 && !bots.state.settings) {
    return (
      <div data-bots-settings className="flex flex-col gap-6">
        <SettingsGroup label="Bots">
          <LoadErrorRow what="bots" message={bots.error} hint="Check that Octo's local service is running, then retry." onRetry={() => void bots.refresh()} />
        </SettingsGroup>
      </div>
    );
  }

  const allBots = bots.state.bots;
  const settings = bots.state.settings;
  const computer = bots.state.computer;

  if (allBots.length === 0) {
    const handleBootstrap = async () => {
      setBootstrapping(true);
      setBootstrapError(null);
      try {
        await bots.bootstrap();
      } catch (e) {
        setBootstrapError(errorMessage(e));
      } finally {
        setBootstrapping(false);
      }
    };

    const hubRole: BotRole = "hub";

    return (
      <div data-bots-settings className="flex flex-col gap-6">
        <SettingsGroup label="Get started" id="row-bots-hub">
          <SettingsRow
            leading={<BotAvatar icon="sparkles" color="accent" role={hubRole} size="md" />}
            title="Initialize Octo Hub"
            description="Create your default Hub bot to coordinate routines, summarize workspace status, and delegate scoped tasks to Spoke bots."
            control={
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="primary" size="sm" icon={Sparkles} loading={bootstrapping} onClick={() => void handleBootstrap()}>
                  Initialize Octo Hub
                </Button>
                <Button variant="secondary" size="sm" icon={Plus} data-add-bot disabled={bootstrapping} onClick={() => setBotSheet({ open: true, bot: null })}>
                  Add bot
                </Button>
              </div>
            }
          />
        </SettingsGroup>
        {bootstrapError && <Notice tone="error">{bootstrapError}</Notice>}
        <BotEditorSheet open={botSheet.open} bot={botSheet.bot} onClose={() => setBotSheet({ open: false, bot: null })} />
      </div>
    );
  }

  const enabledBots = allBots.filter((b) => b.enabled);
  const currentHub = allBots.find((b) => b.role === "hub") ?? allBots.find((b) => b.id === settings?.hub_bot_id) ?? null;
  const hubOptions: SelectOption[] = enabledBots.map((b) => ({
    value: b.id,
    label: b.name,
    description: b.role === "hub" ? "Current Hub" : "Promote to Hub",
  }));
  if (currentHub && !enabledBots.some((b) => b.id === currentHub.id)) {
    hubOptions.unshift({ value: currentHub.id, label: `${currentHub.name} (disabled)` });
  }

  const computerStatus = computerStatusMeta(computer?.state);
  const diskText = computer ? formatBytes(computer.disk_used_bytes) : "0 B";

  const mutateBot = async (work: () => Promise<unknown>) => {
    setRowError(null);
    try {
      await work();
    } catch (e) {
      setRowError(`${errorMessage(e).replace(/\.$/, "")}. Try again.`);
    }
  };

  const handleWake = () => {
    setWaking(true);
    void runComputerSave(async () => {
      try {
        await bots.wakeComputer();
      } finally {
        setWaking(false);
      }
    });
  };

  const handleCleanTemp = () => {
    setCleaning(true);
    void runComputerSave(async () => {
      try {
        await bots.resetComputerTemp();
      } finally {
        setCleaning(false);
      }
    });
  };

  const handleDeleteSkill = async (skillId: string) => {
    setDeletingSkillId(skillId);
    setRowError(null);
    try {
      await bots.deleteSkill(skillId);
      setConfirmDeleteSkillId(null);
    } catch (e) {
      setRowError(`${errorMessage(e).replace(/\.$/, "")}. Try again.`);
    } finally {
      setDeletingSkillId(null);
    }
  };

  return (
    <div data-bots-settings className="flex flex-col gap-6">
      {rowError && <Notice tone="error">{rowError}</Notice>}

      <SettingsGroup label="Hub & delegation" id="row-bots-hub">
        <SettingsRow
          title="Default Hub Bot"
          htmlFor={hubId}
          description="Primary coordinator that summarizes workspace status and delegates tasks to Spoke bots."
          status={<SaveStatus state={hubSave} />}
          control={
            <div className={SELECT_W}>
              <Select
                id={hubId}
                size="sm"
                label="Default Hub Bot"
                placeholder="Choose a Hub bot"
                value={currentHub?.id ?? ""}
                options={hubOptions}
                disabled={hubOptions.length === 0}
                onChange={(botId) => {
                  if (!botId || botId === currentHub?.id) return;
                  void runHubSave(() => bots.updateBot(botId, { role: "hub" }));
                }}
              />
            </div>
          }
        />

        <SettingsRow
          title="Hub-to-Spoke delegation"
          htmlFor={delegationId}
          description="Allow the Hub bot to hand off scoped tasks to enabled Spoke bots."
          status={<SaveStatus state={delegationSave} />}
          control={
            <Switch
              id={delegationId}
              label="Hub-to-Spoke delegation"
              checked={settings?.delegation_enabled ?? true}
              onChange={(next) => void runDelegationSave(() => bots.updateSettings({ delegation_enabled: next }))}
            />
          }
        />

        <SettingsRow
          title="Max concurrent bots"
          htmlFor={concurrentId}
          description="Maximum number of bots that can run turns at the same time."
          status={<SaveStatus state={concurrentSave} />}
          control={
            <div className={SELECT_W}>
              <Select
                id={concurrentId}
                size="sm"
                label="Max concurrent bots"
                value={String(settings?.max_concurrent ?? 4)}
                options={CONCURRENT_OPTIONS}
                onChange={(v) => {
                  const n = Number(v);
                  if (Number.isInteger(n) && n >= 1 && n <= 8) {
                    void runConcurrentSave(() => bots.updateSettings({ max_concurrent: n }));
                  }
                }}
              />
            </div>
          }
        />

        <SettingsRow
          title="Routine timezone"
          htmlFor={timezoneId}
          description="Default timezone used when scheduling new cron routines."
          status={<SaveStatus state={timezoneSave} />}
          control={
            <div className={SELECT_W}>
              <Select
                id={timezoneId}
                size="sm"
                label="Routine timezone"
                value={currentTimezone}
                options={timezoneOptions}
                onChange={(tz) => void runTimezoneSave(() => bots.updateSettings({ timezone: tz }))}
              />
            </div>
          }
        />

        <SettingsRow
          title="Unattended routine policy"
          htmlFor={policyId}
          description="Default safety boundary for scheduled, webhook, and event-triggered routine runs."
          status={<SaveStatus state={policySave} />}
          control={
            <div className={SELECT_W}>
              <Select
                id={policyId}
                size="sm"
                label="Unattended routine policy"
                value={settings?.default_unattended_policy ?? "draft_only"}
                options={UNATTENDED_POLICY_OPTIONS}
                onChange={(v) => {
                  if (isUnattendedPolicy(v)) {
                    void runPolicySave(() => bots.updateSettings({ default_unattended_policy: v }));
                  }
                }}
              />
            </div>
          }
        />
      </SettingsGroup>

      <SettingsGroup
        label="Your Bots"
        id="row-bots-roster"
        aside={
          <Button variant="primary" size="xs" icon={Plus} data-add-bot onClick={() => setBotSheet({ open: true, bot: null })}>
            Add bot
          </Button>
        }
      >
        {allBots.map((bot) => (
          <SettingsRow
            key={bot.id}
            leading={<BotAvatar icon={bot.avatar_icon} color={bot.avatar_color} role={bot.role} size="md" />}
            title={
              <span className="inline-flex min-w-0 flex-wrap items-center gap-1.5">
                <span className="truncate">{bot.name}</span>
                <span className="inline-flex h-5 shrink-0 items-center rounded-full bg-raised px-2 text-xs text-fg-2">
                  {bot.role === "hub" ? "Hub" : "Spoke"}
                </span>
              </span>
            }
            description={routineSummary(bot)}
            control={
              <div className="flex flex-wrap items-center gap-2">
                <IconButton
                  icon={bot.pinned ? Pin : PinOff}
                  label={bot.pinned ? `Unpin ${bot.name} from sidebar` : `Pin ${bot.name} to sidebar`}
                  size="sm"
                  pressed={bot.pinned}
                  onClick={() => void mutateBot(() => bots.updateBot(bot.id, { pinned: !bot.pinned }))}
                />
                <Button variant="quiet" size="sm" iconEnd={ArrowUpRight} onClick={() => navigateToBot(bot.id)}>
                  Open thread
                </Button>
                <Button variant="secondary" size="sm" onClick={() => setBotSheet({ open: true, bot })}>
                  Edit
                </Button>
                <Switch label={`Enable ${bot.name}`} checked={bot.enabled} onChange={(enabled) => void mutateBot(() => bots.updateBot(bot.id, { enabled }))} />
              </div>
            }
          />
        ))}
      </SettingsGroup>

      <SettingsGroup label="Shared computer & workspace" id="row-bots-computer">
        <SettingsRow
          title="Execution backend"
          description="Bots run inside the local harness workspace today. Isolated Docker sandbox support is planned."
          control={<span className="inline-flex h-ctl-xs shrink-0 items-center rounded-full bg-raised px-3 text-xs text-fg-2">Local harness workspace</span>}
        />

        <SettingsRow
          title="Workspace folder"
          description={
            <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <span className="font-mono break-all text-fg-2">{computer?.workspace_path ?? "Not initialized"}</span>
              <span>· {diskText} used</span>
              {computer && computer.active_procs > 0 && (
                <span>· {computer.active_procs === 1 ? "1 active process" : `${computer.active_procs} active processes`}</span>
              )}
            </span>
          }
          control={
            <span className="inline-flex h-ctl-xs shrink-0 items-center gap-2 rounded-full bg-raised px-3 text-xs text-fg-2">
              <span aria-hidden className={cn("size-1.5 rounded-full", computerStatus.dot)} />
              <span>{computerStatus.label}</span>
            </span>
          }
        />

        <SettingsRow
          title="Workspace maintenance"
          description="Wake the shared workspace ahead of runs or clear temporary files created by bots."
          status={<SaveStatus state={computerSave} />}
          control={
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="secondary" size="sm" loading={waking} disabled={cleaning} onClick={handleWake}>
                Wake
              </Button>
              <Button variant="secondary" size="sm" loading={cleaning} disabled={waking} onClick={handleCleanTemp}>
                Clean temp files
              </Button>
            </div>
          }
        />
      </SettingsGroup>

      <SettingsGroup
        label="Shared skills"
        id="row-bots-skills"
        aside={
          <Button variant="secondary" size="xs" icon={Plus} onClick={() => setSkillDialog({ open: true, skill: null })}>
            Add skill
          </Button>
        }
      >
        {bots.skills.length === 0 ? (
          <SettingsRow title="No shared skills yet" description="Create reusable markdown playbooks that any bot or scheduled routine can reference." />
        ) : (
          bots.skills.map((skill) => {
            const confirming = confirmDeleteSkillId === skill.id;
            const deleting = deletingSkillId === skill.id;
            return (
              <SettingsRow
                key={skill.id}
                title={
                  <span className="inline-flex min-w-0 flex-wrap items-center gap-1.5">
                    <span className="truncate">{skill.name}</span>
                    <span className="inline-flex h-5 shrink-0 items-center rounded-full bg-raised px-2 text-xs text-fg-2">
                      {scopeLabel(skill.scope, allBots)}
                    </span>
                    {skill.requires_approval && (
                      <span className="inline-flex h-5 shrink-0 items-center rounded-full bg-raised px-2 text-xs text-fg-3">Approval required</span>
                    )}
                  </span>
                }
                description={skill.description}
                control={
                  confirming ? (
                    <div className="flex items-center gap-2">
                      <Button variant="danger" size="sm" loading={deleting} onClick={() => void handleDeleteSkill(skill.id)}>
                        Confirm delete
                      </Button>
                      <Button variant="quiet" size="sm" disabled={deleting} onClick={() => setConfirmDeleteSkillId(null)}>
                        Cancel
                      </Button>
                    </div>
                  ) : (
                    <div className="flex items-center gap-2">
                      <Button variant="secondary" size="sm" onClick={() => setSkillDialog({ open: true, skill })}>
                        Edit
                      </Button>
                      <Button variant="danger" size="sm" onClick={() => setConfirmDeleteSkillId(skill.id)}>
                        Delete
                      </Button>
                    </div>
                  )
                }
              />
            );
          })
        )}
      </SettingsGroup>

      <BotEditorSheet open={botSheet.open} bot={botSheet.bot} onClose={() => setBotSheet({ open: false, bot: null })} />
      <SkillEditorDialog open={skillDialog.open} skill={skillDialog.skill} bots={allBots} onClose={() => setSkillDialog({ open: false, skill: null })} />
    </div>
  );
}
