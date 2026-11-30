import type { Bot, BotComputerStatus, BotHandoff, BotLibraryItem, BotRoutine } from "@octo/agent-client";
import { Pencil, X } from "lucide-react";
import { useEffect, useRef, useState, type ReactElement } from "react";
import { errorMessage } from "../../lib/format";
import { useBots } from "../../state/bots";
import { BotAvatar } from "../primitives/BotAvatar";
import { Button } from "../primitives/Button";
import { IconButton } from "../primitives/IconButton";
import { Notice } from "../primitives/Notice";
import { ScrollArea } from "../primitives/ScrollArea";
import { Segmented } from "../primitives/Segmented";
import { TextField } from "../primitives/TextField";
import { BotDetailsTab } from "./BotDetailsTab";
import { BotLibraryTab } from "./BotLibraryTab";

export type BotInspectorProps = {
  bot: Bot;
  routines: BotRoutine[];
  handoffs: BotHandoff[];
  library: BotLibraryItem[];
  computer: BotComputerStatus | null;
  onClose(): void;
  onRunPrompt(prompt: string): void;
  onOpenBot(botId: string): void;
  onOpenSettings(): void;
  onOpenMedia(item: { src: string; title: string; subtitle?: string }): void;
  onOpenComputer(): void;
};

type InspectorTab = "details" | "library";

const INSPECTOR_TABS = [
  { id: "details", label: "Details" },
  { id: "library", label: "Library" },
] as const;

function BotNameEditor(props: { bot: Bot }) {
  const { bot } = props;
  const bots = useBots();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(bot.name);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const skipBlurRef = useRef(false);

  useEffect(() => {
    if (!editing) return;
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    el.select();
  }, [editing]);

  const startEdit = () => {
    skipBlurRef.current = false;
    setDraft(bot.name);
    setError(null);
    setEditing(true);
  };

  const cancel = () => {
    skipBlurRef.current = true;
    setDraft(bot.name);
    setError(null);
    setEditing(false);
  };

  const commit = async () => {
    const trimmed = draft.trim();
    if (!trimmed || trimmed === bot.name) {
      setDraft(bot.name);
      setEditing(false);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await bots.updateBot(bot.id, { name: trimmed });
      setEditing(false);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex w-full max-w-full flex-col items-center gap-1">
      {editing ? (
        <TextField
          ref={inputRef}
          size="sm"
          aria-label="Bot name"
          disabled={saving}
          value={draft}
          className="max-w-52 text-center font-medium"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              skipBlurRef.current = true;
              void commit();
            } else if (e.key === "Escape") {
              e.preventDefault();
              cancel();
            }
          }}
          onBlur={() => {
            if (skipBlurRef.current) {
              skipBlurRef.current = false;
              return;
            }
            void commit();
          }}
        />
      ) : (
        <Button
          variant="quiet"
          size="sm"
          iconEnd={Pencil}
          title="Click to rename bot"
          className="max-w-full text-heading font-semibold text-fg [&>svg:last-child]:text-fg-3 [&>svg:last-child]:opacity-0 hover:[&>svg:last-child]:opacity-100"
          onClick={startEdit}
        >
          <span className="truncate">{bot.name}</span>
        </Button>
      )}
      {error && (
        <Notice tone="error" form="line" className="justify-center">
          {error}
        </Notice>
      )}
    </div>
  );
}

/** Right-side Bot Inspector panel with centered identity header, inline rename, and Details / Library tabs. */
export function BotInspector(props: BotInspectorProps): ReactElement {
  const { bot, routines, handoffs, library, computer, onClose, onRunPrompt, onOpenBot, onOpenSettings, onOpenMedia, onOpenComputer } = props;
  const [tab, setTab] = useState<InspectorTab>("details");

  const roleLabel = bot.role === "hub" ? "Hub" : "Spoke";
  const modelSummary = bot.model.trim() || "Default model";

  return (
    <aside data-bot-inspector aria-label={`${bot.name} inspector`} className="flex h-full min-h-0 flex-col bg-panel">
      <div className="flex h-ctl-lg shrink-0 items-center justify-end px-pane">
        <IconButton icon={X} label="Close inspector" size="sm" onClick={onClose} />
      </div>

      <div className="flex shrink-0 flex-col items-center gap-2 border-b border-line px-4 pb-3 text-center">
        <BotAvatar icon={bot.avatar_icon} color={bot.avatar_color} role={bot.role} size="lg" />
        <div className="flex w-full min-w-0 flex-col items-center gap-0.5">
          <BotNameEditor key={bot.id} bot={bot} />
          <p className="max-w-full truncate text-xs text-fg-3" title={`${roleLabel} · ${modelSummary}`}>
            {roleLabel} · {modelSummary}
          </p>
        </div>
        <div data-inspector-tabs className="pt-1">
          <Segmented<InspectorTab> label="Inspector tabs" size="sm" options={INSPECTOR_TABS} value={tab} onChange={setTab} />
        </div>
      </div>

      <ScrollArea className="min-h-0 flex-1">
        {tab === "details" ? (
          <BotDetailsTab
            key={bot.id}
            bot={bot}
            routines={routines}
            handoffs={handoffs}
            computer={computer}
            onRunPrompt={onRunPrompt}
            onOpenBot={onOpenBot}
            onOpenSettings={onOpenSettings}
            onOpenComputer={onOpenComputer}
          />
        ) : (
          <BotLibraryTab key={bot.id} bot={bot} library={library} onOpenMedia={onOpenMedia} />
        )}
      </ScrollArea>
    </aside>
  );
}
