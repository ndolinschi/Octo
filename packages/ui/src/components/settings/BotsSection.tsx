import type { Bot, BotSkill, BotUnattendedPolicy, ProvidersResponse } from "@octo/agent-client";
import { ExternalLink, Pin, PinOff, Plus, Trash2 } from "lucide-react";
import { lazy, Suspense, useEffect, useId, useMemo, useState } from "react";
import { errorMessage } from "../../lib/format";
import { chipLabel, useProviders } from "../../lib/providers";
import { afterBotDeleted, navigateToBot } from "../../lib/route";
import { useApp } from "../../state/app";
import { botGlyphState, useOptionalBots } from "../../state/bots";
import { useNav } from "../../state/nav";
import type { BotTabSection } from "../../state/workspace/layout";
import { Button } from "../primitives/Button";
import { Dialog } from "../primitives/Dialog";
import { Glyph } from "../primitives/Glyph";
import { IconMenu } from "../primitives/IconMenu";
import { Notice } from "../primitives/Notice";
import { Presence } from "../primitives/Presence";
import { Select, type SelectOption } from "../primitives/Select";
import { SkeletonList } from "../primitives/Skeleton";
import { Switch } from "../primitives/Switch";
import { BotAvatar } from "../shared/BotAvatar";
import { BOT_SECTION_TABS } from "../shared/botSectionMeta";
import { LoadErrorRow, SaveStatus, SELECT_W, SettingsGroup, SettingsRow } from "./parts";
import { useSave } from "./useSave";

const BotEditorSheet = lazy(() => import("../shared/BotEditorSheet").then((m) => ({ default: m.BotEditorSheet })));
const SkillEditorDialog = lazy(() => import("./SkillEditorDialog").then((m) => ({ default: m.SkillEditorDialog })));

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
  "America/Los_Angeles",
  "Europe/London",
  "Europe/Berlin",
  "Europe/Bucharest",
  "Asia/Tokyo",
  "Asia/Singapore",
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

function botSummary(bot: Bot, providers: ProvidersResponse | null): string {
  const parts: string[] = [];
  if (bot.role === "hub") parts.push("Coordinator");
  if (bot.routine_count > 0) {
    parts.push(bot.routine_count === 1 ? "1 routine" : `${bot.routine_count} routines`);
  }
  const rawModel = bot.model.trim();
  parts.push(rawModel ? chipLabel(rawModel, providers) : "Default model");
  if (!bot.enabled) parts.push("Disabled");
  return parts.join(" ·\u00A0");
}

function scopeLabel(scope: string, botsByKey: Map<string, string>): string {
  const normalized = scope.trim().toLowerCase();
  if (normalized === "" || normalized === "all" || normalized === "global") return "All bots";
  if (normalized === "hub") return "Coordinator only";
  if (normalized === "spoke") return "Other bots only";
  return botsByKey.get(normalized) ?? scope;
}

function BotRosterRow(props: {
  bot: Bot;
  providers: ProvidersResponse | null;
  onOpenSection(section?: BotTabSection): void;
  onUpdate(patch: { enabled?: boolean; pinned?: boolean }): Promise<unknown>;
  onDelete(): void;
}) {
  const { bot, providers, onOpenSection, onUpdate, onDelete } = props;
  const [saveState, runSave] = useSave();
  const busy = saveState.kind === "saving";
  const glyph = botGlyphState(bot);
  return (
    <SettingsRow
      leading={<BotAvatar icon={bot.avatar_icon} color={bot.avatar_color} size={20} glyph={glyph === "idle" ? null : glyph} />}
      title={bot.name}
      description={botSummary(bot, providers)}
      status={<SaveStatus state={saveState} />}
      control={
        <div className="flex items-center gap-2">
          <Switch label={`Enable ${bot.name}`} checked={bot.enabled} disabled={busy} onChange={(enabled) => void runSave(() => onUpdate({ enabled }))} />
          <Button size="sm" onClick={() => onOpenSection("config")}>
            Configure
          </Button>
          <IconMenu
            size="sm"
            className="-mr-1.5 max-settings:mr-0"
            label={`More actions for ${bot.name}`}
            items={[
              { id: "open", label: "Open chat", icon: ExternalLink, run: () => onOpenSection() },
              { id: "routines", label: "Routines", icon: BOT_SECTION_TABS.routines.icon, run: () => onOpenSection("routines") },
              { id: "library", label: "Library", icon: BOT_SECTION_TABS.library.icon, run: () => onOpenSection("library") },
              { id: "sep-pin", separator: true },
              {
                id: "pin",
                label: bot.pinned ? "Unpin from sidebar" : "Pin to sidebar",
                icon: bot.pinned ? PinOff : Pin,
                run: () => void runSave(() => onUpdate({ pinned: !bot.pinned })),
              },
              { id: "sep-delete", separator: true },
              {
                id: "delete",
                label: "Delete…",
                icon: Trash2,
                disabled: bot.state === "working" || bot.state === "waiting",
                run: onDelete,
              },
            ]}
          />
        </div>
      }
    />
  );
}

/** Settings → Bots (`#/settings/bots`): bots roster, defaults, shared workspace, and reusable skills. */
export function BotsSection() {
  const { bridge } = useApp();
  const nav = useNav();
  const providersLoad = useProviders(bridge);
  const providers = providersLoad.status === "ready" || providersLoad.status === "error" ? providersLoad.list : null;
  const bots = useOptionalBots();
  const refreshSkills = bots?.refreshSkills;

  useEffect(() => {
    if (refreshSkills) void refreshSkills();
  }, [refreshSkills]);

  const [createBotOpen, setCreateBotOpen] = useState(false);
  const [skillDialog, setSkillDialog] = useState<{ open: boolean; skill: BotSkill | null }>({ open: false, skill: null });
  const [cleaning, setCleaning] = useState(false);
  const [cleanNotice, setCleanNotice] = useState<{ tone: "success" | "error"; text: string } | null>(null);
  const [deletingBot, setDeletingBot] = useState<Bot | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const [enabledSave, runEnabledSave] = useSave();
  const [coordinatorSave, runCoordinatorSave] = useSave();
  const [delegationSave, runDelegationSave] = useSave();
  const [concurrentSave, runConcurrentSave] = useSave();
  const [timezoneSave, runTimezoneSave] = useSave();
  const [policySave, runPolicySave] = useSave();

  const enabledId = useId();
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

  const rawBots = bots?.state.bots;
  const botsByKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const b of rawBots ?? []) {
      map.set(b.id.toLowerCase(), b.name);
      map.set(b.slug.toLowerCase(), b.name);
    }
    return map;
  }, [rawBots]);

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
        <SettingsGroup name="Bots">
          <SkeletonList count={3} size="lg" twoLine />
        </SettingsGroup>
      </div>
    );
  }

  if (bots.error && bots.state.bots.length === 0 && !bots.state.settings) {
    return (
      <div data-bots-settings className="flex flex-col gap-6">
        <SettingsGroup name="Bots">
          <LoadErrorRow what="bots" message={bots.error} hint="Check that Octo's local service is running, then retry." onRetry={() => void bots.refresh()} />
        </SettingsGroup>
      </div>
    );
  }

  const allBots = bots.state.bots;
  const settings = bots.state.settings;
  const computer = bots.state.computer;

  const openCreate = () => setCreateBotOpen(true);
  const openBotSection = (botId: string, section?: BotTabSection) => {
    if (section) nav.requestBotSection(botId, section);
    navigateToBot(botId);
  };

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

  const handleCoordinatorChange = (value: string) => {
    if (value === NONE_COORDINATOR) {
      if (!currentCoordinator) return;
      void runCoordinatorSave(() => bots.updateBot(currentCoordinator.id, { role: "spoke" }));
      return;
    }
    if (value === currentCoordinator?.id) return;
    void runCoordinatorSave(() => bots.updateBot(value, { role: "hub" }));
  };

  const handleCleanTemp = async () => {
    setCleaning(true);
    setCleanNotice(null);
    try {
      await bots.resetComputerTemp();
      setCleanNotice({ tone: "success", text: "Temp files cleared." });
    } catch (e) {
      setCleanNotice({ tone: "error", text: `${errorMessage(e).replace(/\.$/, "")}. Try again.` });
    } finally {
      setCleaning(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deletingBot) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      const targetId = deletingBot.id;
      await bots.deleteBot(targetId);
      setDeletingBot(null);
      afterBotDeleted(targetId, nav.workspace()?.closeBotTabs);
    } catch (e) {
      setDeleteError(errorMessage(e));
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div data-bots-settings className="flex flex-col gap-6">
      <SettingsGroup name="Bots" id="row-bots-roster">
        {allBots.length === 0 ? (
          <SettingsRow title="No bots yet" description="Bots are persistent sessions with their own instructions, routines, and shared workspace." />
        ) : (
          allBots.map((bot) => (
            <BotRosterRow
              key={bot.id}
              bot={bot}
              providers={providers}
              onOpenSection={(section) => openBotSection(bot.id, section)}
              onUpdate={(patch) => bots.updateBot(bot.id, patch)}
              onDelete={() => {
                setDeleteError(null);
                setDeletingBot(bot);
              }}
            />
          ))
        )}
        <SettingsRow
          leading={
            <span className="grid size-4 place-items-center text-fg-3">
              <Glyph icon={Plus} size={14} />
            </span>
          }
          title="Add a bot"
          description="Create a persistent bot session from a template or start blank."
          control={
            <Button size="sm" data-add-bot onClick={openCreate}>
              Add
            </Button>
          }
        />
      </SettingsGroup>

      <SettingsGroup label="Defaults">
        <SettingsRow
          rowId="bots-enabled"
          title="Bots on"
          htmlFor={enabledId}
          description="When off, no bot takes messages and no routine runs."
          status={<SaveStatus state={enabledSave} />}
          control={
            <Switch
              id={enabledId}
              label="Bots on"
              checked={settings?.enabled ?? true}
              onChange={(next) => void runEnabledSave(() => bots.updateSettings({ enabled: next }))}
            />
          }
        />

        <SettingsRow
          rowId="bots-coordinator"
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
          rowId="bots-delegation"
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
          rowId="bots-concurrent"
          title="Max concurrent bots"
          htmlFor={concurrentId}
          description="Maximum number of bots that can run turns at the same time. Others wait in their queue."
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
          rowId="bots-timezone"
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
          rowId="bots-unattended"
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

      <SettingsGroup label="Workspace">
        <SettingsRow
          rowId="bots-workspace"
          title="Workspace folder"
          description={
            <>
              <span className="font-mono break-all text-fg-2">{computer?.workspace_path ?? "Not initialized"}</span>
              {" · "}
              <span className="tabular-nums">{diskText} used</span>
              {computer && computer.active_procs > 0 && (
                <>
                  {" · "}
                  <span className="tabular-nums">{computer.active_procs === 1 ? "1 active process" : `${computer.active_procs} active processes`}</span>
                </>
              )}
            </>
          }
          status={cleanNotice ? <Notice tone={cleanNotice.tone}>{cleanNotice.text}</Notice> : undefined}
          control={
            <Button size="sm" loading={cleaning} onClick={() => void handleCleanTemp()}>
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
            const cleanDesc = skill.description.trim().replace(/\.$/, "");
            const meta = [cleanDesc, scopeLabel(skill.scope, botsByKey), skill.requires_approval ? "Approval required" : null].filter(Boolean).join(" · ");
            return (
              <SettingsRow
                key={skill.id}
                title={skill.name}
                description={meta}
                control={
                  <Button size="sm" onClick={() => setSkillDialog({ open: true, skill })}>
                    Edit
                  </Button>
                }
              />
            );
          })
        )}
        <SettingsRow
          title="Add a skill"
          description="Save reusable markdown instructions that bots and routines can follow."
          control={
            <Button size="sm" data-add-skill onClick={() => setSkillDialog({ open: true, skill: null })}>
              Add
            </Button>
          }
        />
      </SettingsGroup>

      {createBotOpen && (
        <Suspense fallback={null}>
          <BotEditorSheet open={createBotOpen} bot={null} onClose={() => setCreateBotOpen(false)} />
        </Suspense>
      )}
      {skillDialog.open && (
        <Suspense fallback={null}>
          <SkillEditorDialog open={skillDialog.open} skill={skillDialog.skill} bots={allBots} onClose={() => setSkillDialog({ open: false, skill: null })} />
        </Suspense>
      )}
      <Presence show={deletingBot !== null}>
        {deletingBot && (
          <Dialog
            title={`Delete ${deletingBot.name}?`}
            onClose={() => setDeletingBot(null)}
            footer={
              <>
                <Button variant="quiet" size="sm" onClick={() => setDeletingBot(null)}>
                  Cancel
                </Button>
                <Button variant="danger" size="sm" loading={deleting} onClick={() => void handleConfirmDelete()}>
                  Delete bot
                </Button>
              </>
            }
          >
            {deleteError && <Notice tone="error">{deleteError}</Notice>}
            {deletingBot.state === "working" && <Notice tone="warn">Stop this bot before deleting it.</Notice>}
          </Dialog>
        )}
      </Presence>
    </div>
  );
}
