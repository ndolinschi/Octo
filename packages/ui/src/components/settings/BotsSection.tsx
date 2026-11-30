import type { Bot, BotSkill, BotUnattendedPolicy } from "@octo/agent-client";
import { Pin, PinOff } from "lucide-react";
import { useId, useMemo, useState } from "react";
import { errorMessage } from "../../lib/format";
import { chipLabel } from "../../lib/providers/providers";
import { navigateToBot } from "../../lib/route";
import type { GlyphState } from "../../lib/stateGlyph";
import { useOptionalBots } from "../../state/bots";
import { Button } from "../primitives/Button";
import { IconButton } from "../primitives/IconButton";
import { Notice } from "../primitives/Notice";
import { Select, type SelectOption } from "../primitives/Select";
import { SkeletonList } from "../primitives/Skeleton";
import { StateGlyph } from "../primitives/StateGlyph";
import { Switch } from "../primitives/Switch";
import { BotEditorSheet } from "../shared/BotEditorSheet";
import { LoadErrorRow, SaveStatus, SELECT_W, SettingsGroup, SettingsRow } from "./parts";
import { SkillEditorDialog } from "./SkillEditorDialog";
import { useSave } from "./useSave";

const NONE_COORDINATOR = "__none__";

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

function botGlyph(bot: Bot): GlyphState {
  if (bot.state === "working") return "working";
  if (bot.state === "waiting" || bot.needs_you) return "needs";
  if (bot.state === "failed") return "failed";
  if (bot.state === "queued") return "queued";
  if (bot.state === "stopped" || !bot.enabled) return "stopped";
  return "idle";
}

function botSummary(bot: Bot): string {
  const parts: string[] = [];
  if (bot.role === "hub") parts.push("Coordinator");
  if (bot.routine_count > 0) {
    parts.push(bot.routine_count === 1 ? "1 routine" : `${bot.routine_count} routines`);
  }
  const rawModel = bot.model.trim();
  parts.push(rawModel ? chipLabel(rawModel, null) : "Default model");
  if (!bot.enabled) parts.push("Disabled");
  return parts.join(" · ");
}

function scopeLabel(scope: string, bots: readonly Bot[]): string {
  const normalized = scope.trim().toLowerCase();
  if (normalized === "" || normalized === "all" || normalized === "global") return "All bots";
  if (normalized === "hub") return "Coordinator only";
  if (normalized === "spoke") return "Other bots only";
  const match = bots.find((b) => b.id.toLowerCase() === normalized || b.slug.toLowerCase() === normalized);
  return match ? match.name : scope;
}

/** Settings → Bots (`#/settings/bots`): bots roster, defaults, shared workspace, and reusable skills. */
export function BotsSection() {
  const bots = useOptionalBots();

  const [botSheet, setBotSheet] = useState<{ open: boolean; bot: Bot | null }>({ open: false, bot: null });
  const [skillDialog, setSkillDialog] = useState<{ open: boolean; skill: BotSkill | null }>({ open: false, skill: null });
  const [confirmDeleteSkillId, setConfirmDeleteSkillId] = useState<string | null>(null);
  const [cleaning, setCleaning] = useState(false);
  const [deletingSkillId, setDeletingSkillId] = useState<string | null>(null);
  const [rowError, setRowError] = useState<string | null>(null);

  const [coordinatorSave, runCoordinatorSave] = useSave();
  const [delegationSave, runDelegationSave] = useSave();
  const [concurrentSave, runConcurrentSave] = useSave();
  const [timezoneSave, runTimezoneSave] = useSave();
  const [policySave, runPolicySave] = useSave();
  const [computerSave, runComputerSave] = useSave();

  const coordinatorId = useId();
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
          This connection does not expose the Bots API. Upgrade or restart Octo&apos;s local service to manage bots.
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

  const openCreate = () => setBotSheet({ open: true, bot: null });

  const enabledBots = allBots.filter((b) => b.enabled);
  const currentCoordinator = allBots.find((b) => b.role === "hub") ?? null;
  const coordinatorOptions: SelectOption[] = [
    { value: NONE_COORDINATOR, label: "None" },
    ...enabledBots.map((b) => ({
      value: b.id,
      label: b.name,
    })),
  ];
  if (currentCoordinator && !enabledBots.some((b) => b.id === currentCoordinator.id)) {
    coordinatorOptions.splice(1, 0, { value: currentCoordinator.id, label: `${currentCoordinator.name} (disabled)` });
  }

  const diskText = computer ? formatBytes(computer.disk_used_bytes) : "0 B";

  const mutateBot = async (work: () => Promise<unknown>) => {
    setRowError(null);
    try {
      await work();
    } catch (e) {
      setRowError(`${errorMessage(e).replace(/\.$/, "")}. Try again.`);
    }
  };

  const handleCoordinatorChange = (value: string) => {
    if (value === NONE_COORDINATOR) {
      if (!currentCoordinator) return;
      void runCoordinatorSave(() => bots.updateBot(currentCoordinator.id, { role: "spoke" }));
      return;
    }
    if (value === currentCoordinator?.id) return;
    void runCoordinatorSave(() => bots.updateBot(value, { role: "hub" }));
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

      <SettingsGroup label="Bots" id="row-bots-roster">
        {allBots.length === 0 ? (
          <SettingsRow title="No bots yet" description="Bots are persistent sessions with their own instructions, routines, and shared workspace." />
        ) : (
          allBots.map((bot) => (
            <SettingsRow
              key={bot.id}
              leading={<StateGlyph state={botGlyph(bot)} size={12} box={16} label />}
              title={bot.name}
              description={botSummary(bot)}
              control={
                <div className="flex flex-wrap items-center gap-2">
                  <IconButton
                    icon={bot.pinned ? Pin : PinOff}
                    variant="quiet"
                    label={bot.pinned ? `Unpin ${bot.name} from sidebar` : `Pin ${bot.name} to sidebar`}
                    size="sm"
                    pressed={bot.pinned}
                    onClick={() => void mutateBot(() => bots.updateBot(bot.id, { pinned: !bot.pinned }))}
                  />
                  <Button variant="quiet" size="sm" onClick={() => navigateToBot(bot.id)}>
                    Open
                  </Button>
                  <Button variant="secondary" size="sm" onClick={() => setBotSheet({ open: true, bot })}>
                    Edit
                  </Button>
                  <Switch
                    label={`Enable ${bot.name}`}
                    checked={bot.enabled}
                    onChange={(enabled) => void mutateBot(() => bots.updateBot(bot.id, { enabled }))}
                  />
                </div>
              }
            />
          ))
        )}
        <SettingsRow
          title="Add a bot"
          description="Create a persistent bot session from a template or start blank."
          control={
            <Button variant="secondary" size="sm" data-add-bot onClick={openCreate}>
              Add
            </Button>
          }
        />
      </SettingsGroup>

      <SettingsGroup label="Defaults" id="row-bots-hub">
        <SettingsRow
          title="Coordinator bot"
          htmlFor={coordinatorId}
          description="Optional bot that summarizes status and delegates scoped work to other bots."
          status={<SaveStatus state={coordinatorSave} />}
          control={
            <div className={SELECT_W}>
              <Select
                id={coordinatorId}
                size="sm"
                label="Coordinator bot"
                value={currentCoordinator?.id ?? NONE_COORDINATOR}
                options={coordinatorOptions}
                disabled={allBots.length === 0}
                onChange={handleCoordinatorChange}
              />
            </div>
          }
        />

        <SettingsRow
          title="Bot-to-bot delegation"
          htmlFor={delegationId}
          description="Allow bots to delegate scoped tasks to each other."
          status={<SaveStatus state={delegationSave} />}
          control={
            <Switch
              id={delegationId}
              label="Bot-to-bot delegation"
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
          description="Default timezone used when scheduling new routines."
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
          title="Unattended routines"
          htmlFor={policyId}
          description="Default safety boundary for scheduled, webhook, and event-triggered runs."
          status={<SaveStatus state={policySave} />}
          control={
            <div className={SELECT_W}>
              <Select
                id={policyId}
                size="sm"
                label="Unattended routines"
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

      <SettingsGroup label="Workspace" id="row-bots-computer">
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
          status={<SaveStatus state={computerSave} />}
          control={
            <Button variant="quiet" size="sm" loading={cleaning} onClick={handleCleanTemp}>
              Clean temp
            </Button>
          }
        />
      </SettingsGroup>

      <SettingsGroup label="Skills" id="row-bots-skills">
        {bots.skills.length === 0 ? (
          <SettingsRow title="No skills yet" description="Create reusable markdown instructions that bots and routines can follow." />
        ) : (
          bots.skills.map((skill) => {
            const confirming = confirmDeleteSkillId === skill.id;
            const deleting = deletingSkillId === skill.id;
            const meta = [skill.description, scopeLabel(skill.scope, allBots), skill.requires_approval ? "Approval required" : null]
              .filter(Boolean)
              .join(" · ");
            return (
              <SettingsRow
                key={skill.id}
                title={skill.name}
                description={meta}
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
                      <Button variant="quiet" size="sm" className="text-err! hover:text-err!" onClick={() => setConfirmDeleteSkillId(skill.id)}>
                        Delete
                      </Button>
                    </div>
                  )
                }
              />
            );
          })
        )}
        <SettingsRow
          title="Add a skill"
          description="Save reusable markdown instructions that bots and routines can follow."
          control={
            <Button variant="secondary" size="sm" data-add-skill onClick={() => setSkillDialog({ open: true, skill: null })}>
              Add
            </Button>
          }
        />
      </SettingsGroup>

      <BotEditorSheet open={botSheet.open} bot={botSheet.bot} onClose={() => setBotSheet({ open: false, bot: null })} />
      <SkillEditorDialog open={skillDialog.open} skill={skillDialog.skill} bots={allBots} onClose={() => setSkillDialog({ open: false, skill: null })} />
    </div>
  );
}
