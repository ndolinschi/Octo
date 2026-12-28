import type { ModeEnforcement, SessionModeInfo } from "@octo/agent-client";
import {
  BookOpen,
  Bot,
  Code2,
  Eye,
  FilePen,
  FlaskConical,
  ListChecks,
  MessageCircleQuestionMark,
  ShieldCheck,
  ShieldOff,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import { useState } from "react";
import { MODE_DETAIL, MODE_LABEL, modeChipLabel } from "../../lib/modeLabels";
import { DEFAULT_SESSION_MODES, MODES, enforcementBadge, findSessionMode, requiresModeConfirmation } from "../../lib/modes";
import { settingsHref } from "../../lib/route";
import { Button } from "../primitives/Button";
import { Chip } from "../primitives/Chip";
import { Dialog } from "../primitives/Dialog";
import { Menu, type MenuItem } from "../primitives/Menu";
import { Notice } from "../primitives/Notice";
import { Presence } from "../primitives/Presence";
import type { ChipProps } from "./ComposerChips";
import { useChipMenu } from "./chipMenu";

const ICON_BY_NAME: Record<string, LucideIcon> = {
  default: ShieldCheck,
  agent: Wrench,
  accept_edits: FilePen,
  pencil: FilePen,
  plan: ListChecks,
  "list-checks": ListChecks,
  bypass: ShieldOff,
  "shield-off": ShieldOff,
  zap: ShieldOff,
  ask: MessageCircleQuestionMark,
  autopilot: Bot,
  eye: Eye,
  book: BookOpen,
  "book-open": BookOpen,
  docs: BookOpen,
  flask: FlaskConical,
  "flask-conical": FlaskConical,
  test: FlaskConical,
  code: Code2,
  terminal: Terminal,
  sparkles: Sparkles,
  sliders: SlidersHorizontal,
  wrench: Wrench,
  shield: ShieldCheck,
};

function iconForMode(modeId: string, option?: SessionModeInfo): LucideIcon {
  const named = option?.icon?.trim().toLowerCase();
  if (named && ICON_BY_NAME[named]) return ICON_BY_NAME[named];
  if (ICON_BY_NAME[modeId]) return ICON_BY_NAME[modeId];
  if (option?.group === "mod") return Sparkles;
  if (option?.group === "native") return Terminal;
  return ShieldCheck;
}

/** What sets a row apart: where a custom mode comes from, and "Native" where Octo is not the one enforcing it. */
function detailForOption(m: SessionModeInfo): string | undefined {
  const source = m.group !== "mod" ? null : m.source === "plugin" ? "Plugin" : m.source === "local" ? "Local" : null;
  // Under "Agent modes" every row is native: the heading says it.
  const native = m.enforcement === "native" && m.group !== "native" ? enforcementBadge(m.enforcement) : null;
  return [source, native].filter(Boolean).join(" · ") || undefined;
}

/**
 * Claude Code-style Mode pill & picker in the composer control row.
 * Displays built-in modes (Ask before edits, Accept edits, Plan, Bypass), native ACP modes, and custom
 * modes ("Enforced by Octo" once, or "Enforced by the agent" when every built-in is native; `"Native"` marks the exceptions), and gates Bypass behind a confirmation dialog.
 */
export function ModeChip(
  props: ChipProps & {
    value: string;
    enforcement: ModeEnforcement;
    modes: readonly SessionModeInfo[];
    sessionBacked: boolean;
    isDefault: boolean;
    onChoose(mode: string, opts?: { confirmed?: boolean }): Promise<void> | void;
    onMakeDefault?: (() => Promise<void> | void) | undefined;
  },
) {
  const { ref, open, setOpen, at } = useChipMenu(props.onOpenChange);
  const [confirmTarget, setConfirmTarget] = useState<SessionModeInfo | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const pos = open ? at() : null;

  const list = props.modes.length > 0 ? props.modes : DEFAULT_SESSION_MODES;
  const activeOption = findSessionMode(list, props.value);
  const activeEnforcement = activeOption?.enforcement ?? props.enforcement;
  const label = modeChipLabel(props.value, activeOption);
  const isBypass = requiresModeConfirmation(activeOption, props.value);
  const icon = iconForMode(props.value, activeOption);

  const selectMode = (option: SessionModeInfo) => {
    if (requiresModeConfirmation(option, option.id)) {
      setConfirmError(null);
      setConfirmTarget(option);
      return;
    }
    void Promise.resolve(props.onChoose(option.id)).catch(() => undefined);
  };

  const confirmBypass = async () => {
    if (!confirmTarget || confirmBusy) return;
    setConfirmBusy(true);
    setConfirmError(null);
    try {
      await props.onChoose(confirmTarget.id, { confirmed: true });
      setConfirmTarget(null);
    } catch (e) {
      setConfirmError(e instanceof Error ? e.message : String(e));
    } finally {
      setConfirmBusy(false);
    }
  };

  const buildItems = (): MenuItem[] => {
    if (!props.sessionBacked) {
      return [
        ...MODES.map((m) => ({
          id: m,
          label: MODE_LABEL[m],
          sub: MODE_DETAIL[m],
          checked: m === props.value,
          run: () => void props.onChoose(m),
        })),
        ...(props.onMakeDefault
          ? [
              { id: "sep", separator: true as const },
              {
                id: "default",
                label: `Make ${label} the project's default`,
                disabled: props.isDefault,
                run: () => void props.onMakeDefault?.(),
              },
            ]
          : []),
      ];
    }

    const builtins = list.filter((m) => m.group === "builtin");
    const natives = list.filter((m) => m.group === "native");
    const mods = list.filter((m) => m.group === "mod");
    const toRow = (m: SessionModeInfo): MenuItem => {
      const detail = builtinsByAgent && m.group === "builtin" ? undefined : detailForOption(m);
      return {
        id: m.id,
        label: m.label,
        icon: iconForMode(m.id, m),
        ...(m.description ? { sub: m.description } : {}),
        ...(detail ? { detail } : {}),
        checked: m.id === props.value || m.id === activeOption?.id,
        title: `${m.label} (${enforcementBadge(m.enforcement)})${m.description ? ` — ${m.description}` : ""}`,
        run: () => selectMode(m),
      };
    };

    const items: MenuItem[] = [{ id: "cap-modes", caption: "Modes", shortcut: "Shift+Tab" }];
    // Said once, under the first heading it is true of. All built-ins the agent's own: one line says so; else a row Octo does not
    // enforce is marked "Native".
    const octoNote: MenuItem = { id: "cap-octo", caption: enforcementBadge("octo") };
    const builtinsByOcto = builtins.some((m) => m.enforcement === "octo");
    const builtinsByAgent = builtins.length > 0 && builtins.every((m) => m.enforcement === "native");
    if (builtinsByOcto) items.push(octoNote);
    if (builtinsByAgent) items.push({ id: "cap-agent", caption: "Enforced by the agent" });
    items.push(...builtins.map(toRow));
    if (natives.length > 0) {
      items.push({ id: "sep-native", separator: true }, { id: "cap-native", caption: "Agent modes" }, ...natives.map(toRow));
    }
    if (mods.length > 0) {
      items.push({ id: "sep-mods", separator: true }, { id: "cap-mods", caption: "Custom modes" });
      if (!builtinsByOcto && mods.some((m) => m.enforcement === "octo")) items.push(octoNote);
      items.push(...mods.map(toRow));
    }
    items.push(
      { id: "sep-manage", separator: true },
      {
        id: "manage-modes",
        label: "Manage modes…",
        icon: SlidersHorizontal,
        run: () => {
          window.location.hash = settingsHref("modes");
        },
      },
    );
    return items;
  };

  const tip = props.sessionBacked
    ? `Mode: ${activeOption?.label ?? label} · ${enforcementBadge(activeEnforcement)}. Shift+Tab cycles modes.`
    : `Mode: ${label}${props.isDefault ? "" : " (this message only)"}. Shift+Tab changes it.`;

  return (
    <>
      <span className="sr-only" aria-live="polite" aria-atomic="true">
        {`Mode ${label}. Shift+Tab cycles modes.`}
      </span>
      <Chip
        ref={ref}
        icon={icon}
        name="Mode"
        label={label}
        tip={tip}
        bare={props.bare}
        open={open}
        warn={isBypass}
        disabled={props.disabled}
        aria-haspopup="menu"
        aria-keyshortcuts="Shift+Tab"
        data-chip="mode"
        data-mode-id={activeOption?.id ?? props.value}
        data-mode-enforcement={activeEnforcement}
        onClick={() => setOpen(!open)}
      />
      <Presence show={pos !== null}>
        {pos && <Menu label="Mode" x={pos.x} y={pos.y} above ignoreRef={ref} onClose={() => setOpen(false)} items={buildItems()} />}
      </Presence>
      <Presence show={confirmTarget !== null}>
        {confirmTarget && (
          <Dialog
            title={`Switch to ${confirmTarget.label}?`}
            description="Bypass permissions skips approval prompts for file edits and shell commands in this session."
            width="sm"
            onClose={() => {
              if (!confirmBusy) setConfirmTarget(null);
            }}
            footer={
              <>
                <Button variant="quiet" size="sm" disabled={confirmBusy} onClick={() => setConfirmTarget(null)}>
                  Cancel
                </Button>
                <Button variant="danger" size="sm" loading={confirmBusy} disabled={confirmBusy} onClick={() => void confirmBypass()}>
                  Enable Bypass
                </Button>
              </>
            }
          >
            <div data-bypass-confirm className="flex flex-col gap-3">
              <Notice tone="warn" form="block" title="Unattended execution warning">
                Edits, writes, and commands will run immediately without asking for approval. Bypass is never set as the default for new sessions.
              </Notice>
              {confirmError && <Notice tone="error">{confirmError}</Notice>}
            </div>
          </Dialog>
        )}
      </Presence>
    </>
  );
}
