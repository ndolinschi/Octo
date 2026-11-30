import type {
  Approval,
  ApprovalAnswer,
  ApprovalOption,
  Bot,
  BotComputerState,
  BotComputerStatus,
  BotHandoff,
  BotLibraryItem,
  BotRoutineRun,
  BotThread,
  ContentBlock,
  InputAnswer,
  InputRequest,
  Message,
} from "@octo/agent-client";
import {
  ArrowUp,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Cpu,
  FileText,
  Globe,
  Image,
  Lock,
  MessageSquarePlus,
  PanelLeft,
  PanelRight,
  Settings,
  Square,
  Terminal,
  X,
} from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { Components } from "react-markdown";
import { cn } from "../../lib/cn";
import { errorMessage, formatDuration } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import { imageSource } from "../../lib/markdownImage";
import { mayGrantBeyondOnce } from "../../lib/remoteDevice";
import type { NormalForm } from "../../lib/schemaForm/schema";
import { formOfRequest } from "../../lib/schemaForm/summary";
import { toolMeta } from "../../lib/tools";
import {
  APPROVAL_TIMEOUT_MS,
  APPROVAL_URGENT_MS,
  answerFor,
  approvalCaption,
  approvalDeadline,
  formatCountdown,
  isAllowOption,
  optionAnswer,
  resolutionLabel,
  turnScopeLabel,
  type ApprovalAction,
  type Resolution,
} from "../../lib/v7/approval";
import { splitPath } from "../../lib/v7/changes";
import { hostOf } from "../../lib/v7/patch";
import { useApp } from "../../state/app";
import { useHost } from "../../state/host";
import { BotAvatar } from "../primitives/BotAvatar";
import { Button } from "../primitives/Button";
import { Card } from "../primitives/Card";
import { EmptyState } from "../primitives/EmptyState";
import { Glyph } from "../primitives/Glyph";
import { IconButton } from "../primitives/IconButton";
import { InlineButton } from "../primitives/InlineButton";
import { Notice } from "../primitives/Notice";
import { ScrollArea } from "../primitives/ScrollArea";
import { StateGlyph } from "../primitives/StateGlyph";
import { Spinner } from "../primitives/Status";
import { TextArea } from "../primitives/TextField";
import { Markdown } from "../shared/Markdown";
import { ImageChip } from "../shared/MarkdownImage";
import { RequestCard } from "../shared/RequestCard";
import { SchemaForm } from "../shared/SchemaForm";
import { useSchemaForm } from "../shared/useSchemaForm";
import { HandoffCard } from "./HandoffCard";
import type { LightboxMedia } from "./MediaLightbox";
import { RoutineRunBadge } from "./RoutineRunBadge";

export type BotThreadViewProps = {
  bot: Bot;
  allBots: readonly Bot[];
  thread: BotThread | null;
  handoffs: readonly BotHandoff[];
  library: readonly BotLibraryItem[];
  computer: BotComputerStatus | null;
  loading: boolean;
  error: string | null;
  inspectorOpen: boolean;
  showRailToggle: boolean;
  draft: string;
  draftNonce: number;
  onDraftChange(next: string): void;
  onRefresh(): void;
  onToggleRail(): void;
  onToggleInspector(): void;
  onOpenBot(botId: string): void;
  onOpenSettings(): void;
  onOpenComputer(): void;
  onOpenMedia(item: LightboxMedia): void;
};

const COMPUTER_STATE_META: Record<BotComputerState, { label: string; dot: string; tone: string }> = {
  idle: { label: "Idle", dot: "bg-fg-3", tone: "text-fg-2" },
  waking: { label: "Waking", dot: "bg-warn", tone: "text-warn" },
  active: { label: "Active", dot: "bg-ok", tone: "text-ok" },
  error: { label: "Error", dot: "bg-err", tone: "text-err" },
};

function dayKeyOf(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "unknown";
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function formatTimeOfDay(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

function formatDayDivider(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const target = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const diffDays = Math.round((today.getTime() - target.getTime()) / 86_400_000);
  const time = formatTimeOfDay(iso);
  const dayLabel =
    diffDays === 0
      ? "Today"
      : diffDays === 1
        ? "Yesterday"
        : d.toLocaleDateString(undefined, {
            month: "short",
            day: "numeric",
            ...(d.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}),
          });
  return time ? `${dayLabel} · ${time}` : dayLabel;
}

function formatToolDuration(ms: number | undefined): string | null {
  if (ms === undefined || !Number.isFinite(ms)) return null;
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  return formatDuration(ms);
}

function formatJson(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

type ToolCallEntry = {
  id: string;
  name: string;
  input: unknown;
  result?: Extract<ContentBlock, { type: "tool_result" }>;
};

function pairToolCalls(content: readonly ContentBlock[]): {
  toolsByUseId: Map<string, ToolCallEntry>;
  matchedResultIds: Set<string>;
} {
  const resultsById = new Map<string, Extract<ContentBlock, { type: "tool_result" }>>();
  for (const block of content) {
    if (block.type === "tool_result") resultsById.set(block.tool_use_id, block);
  }
  const toolsByUseId = new Map<string, ToolCallEntry>();
  const matchedResultIds = new Set<string>();
  for (const block of content) {
    if (block.type === "tool_use") {
      const result = resultsById.get(block.id);
      if (result) matchedResultIds.add(block.id);
      toolsByUseId.set(block.id, {
        id: block.id,
        name: block.name,
        input: block.input,
        ...(result ? { result } : {}),
      });
    }
  }
  return { toolsByUseId, matchedResultIds };
}

function messageMentionsHandoff(msg: Message, handoffId: string): boolean {
  for (const block of msg.content) {
    if (block.type === "tool_result" && block.content.includes(handoffId)) return true;
  }
  return false;
}

function mergeHandoffs(primary: readonly BotHandoff[], secondary: readonly BotHandoff[]): BotHandoff[] {
  const map = new Map<string, BotHandoff>();
  for (const h of secondary) map.set(h.id, h);
  for (const h of primary) map.set(h.id, h);
  return [...map.values()].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
}

function activeMentionPrefix(text: string): string | null {
  const match = /(?:^|\s)@([a-zA-Z0-9_-]*)$/.exec(text);
  return match?.[1] ?? null;
}

function applyMention(text: string, slug: string): string {
  const match = /(?:^|\s)@([a-zA-Z0-9_-]*)$/.exec(text);
  if (!match) {
    const sep = text.length > 0 && !/\s$/.test(text) ? " " : "";
    return `${text}${sep}@${slug} `;
  }
  const start = match.index + (match[0].startsWith("@") ? 0 : 1);
  return `${text.slice(0, start)}@${slug} `;
}

function ToolCallCard({ entry }: { entry: ToolCallEntry }) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const meta = toolMeta(entry.name, entry.input);
  const status = !entry.result ? "running" : entry.result.is_error ? "error" : "done";
  const statusLabel = status === "running" ? "Running" : status === "error" ? "Error" : "Done";
  const statusTone = status === "running" ? "text-accent" : status === "error" ? "text-err" : "text-ok";
  const duration = formatToolDuration(entry.result?.duration_ms);
  const summary = [meta.verb, meta.arg].filter(Boolean).join(" ");

  return (
    <div data-tool-card={entry.id} className="overflow-hidden rounded-md border border-line bg-raised/70">
      <Button
        variant="quiet"
        size="xs"
        aria-expanded={open}
        aria-controls={open ? bodyId : undefined}
        onClick={() => setOpen((v) => !v)}
        className="h-auto min-h-8 w-full justify-start gap-2 rounded-none px-2.5 py-1.5 text-left"
      >
        <Glyph icon={Terminal} size={14} className="shrink-0 text-fg-3" />
        <span className="shrink-0 font-medium text-fg">Computer</span>
        <span aria-hidden className="text-fg-3">
          ·
        </span>
        <span className={cn("shrink-0 font-medium", statusTone)}>{statusLabel}</span>
        {summary && <span className="min-w-0 flex-1 truncate font-mono text-xs text-fg-2">{summary}</span>}
        {duration && <span className="ml-auto shrink-0 text-xs text-fg-3 tabular-nums">{duration}</span>}
        <Glyph icon={open ? ChevronDown : ChevronRight} size={14} className="shrink-0 text-fg-3" />
      </Button>
      {open && (
        <div id={bodyId} className="flex flex-col gap-2 border-t border-line p-2.5 text-xs">
          <div className="flex flex-col gap-1">
            <span className="font-medium text-fg-3">{entry.name}</span>
            <pre className="octo-code octo-code-surface max-h-40 overflow-auto rounded-sm p-2 font-mono text-xs leading-5 wrap-anywhere whitespace-pre-wrap text-fg-2">
              {formatJson(entry.input)}
            </pre>
          </div>
          {entry.result && (
            <div className="flex flex-col gap-1">
              <span className={cn("font-medium", entry.result.is_error ? "text-err" : "text-fg-3")}>{entry.result.is_error ? "Error output" : "Output"}</span>
              <pre className="octo-code octo-code-surface max-h-52 overflow-auto rounded-sm p-2 font-mono text-xs leading-5 wrap-anywhere whitespace-pre-wrap text-fg">
                {entry.result.content || "(empty output)"}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function AttachmentThumb(props: { projectId: string; block: Extract<ContentBlock, { type: "image" }>; onOpenMedia(item: LightboxMedia): void }) {
  const { bridge } = useApp();
  const { projectId, block, onOpenMedia } = props;
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const fetchAtt = bridge.fetchAttachment;
    if (!fetchAtt) return;
    let alive = true;
    let objectUrl: string | null = null;
    void fetchAtt(projectId, block.attachment_id)
      .then((res) => {
        if (!alive) return;
        objectUrl = URL.createObjectURL(new Blob([res.data], { type: res.type || block.media_type }));
        setUrl(objectUrl);
      })
      .catch(() => {
        if (alive) setFailed(true);
      });
    return () => {
      alive = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [bridge.fetchAttachment, projectId, block.attachment_id, block.media_type]);

  const title = block.name || "Image attachment";
  if (failed || !bridge.fetchAttachment) {
    return <ImageChip alt={title} title="Unable to load attachment preview" />;
  }
  if (!url) {
    return (
      <div className="flex h-36 w-56 items-center justify-center rounded-md border border-line bg-raised">
        <Spinner size="sm" />
      </div>
    );
  }
  return (
    <InlineButton
      onPress={() => onOpenMedia({ src: url, title, subtitle: `${block.width}×${block.height}` })}
      className="group inline-flex max-w-full cursor-pointer flex-col overflow-hidden rounded-md border border-line bg-raised text-left focus-inset transition-colors hover:border-line-strong"
    >
      <img src={url} alt={title} className="max-h-56 max-w-sm bg-window object-contain" />
      <span className="flex items-center gap-1.5 border-t border-line px-2 py-1 text-xs text-fg-2">
        <Glyph icon={Image} size={12} className="shrink-0 text-fg-3" />
        <span className="min-w-0 truncate">{title}</span>
      </span>
    </InlineButton>
  );
}

function LightboxMarkdownImage(props: { src: string | undefined; alt: string | undefined; onOpenMedia(item: LightboxMedia): void }) {
  const { src, alt, onOpenMedia } = props;
  const source = imageSource(src);
  const [loaded, setLoaded] = useState(false);

  if (src && (source.kind === "inline" || (source.kind === "remote" && loaded))) {
    const title = alt?.trim() || "Image preview";
    return (
      <InlineButton
        onPress={() => onOpenMedia({ src, title })}
        className="my-2 inline-block max-w-full cursor-pointer overflow-hidden rounded-md border border-line bg-window focus-inset transition-colors hover:border-line-strong"
      >
        <img src={src} alt={title} referrerPolicy="no-referrer" className="max-h-72 max-w-full rounded-md object-contain" />
      </InlineButton>
    );
  }
  if (source.kind === "remote") {
    return (
      <ImageChip
        alt={alt}
        title={`Not loaded: images from other sites load only when you ask (${source.host})`}
        detail={source.host}
        action={
          <InlineButton onPress={() => setLoaded(true)} className="shrink-0 text-link hover:underline">
            Load image
          </InlineButton>
        }
      />
    );
  }
  return <ImageChip alt={alt} title="This image is not loaded" />;
}

function BotApprovalSubject({ approval }: { approval: Approval }) {
  const { detail } = approval;
  const path = approval.kind === "memory" ? null : detail.path ? splitPath(detail.path) : null;
  const url = detail.url ?? "";
  const host = url ? hostOf(url) : "";
  const why =
    approval.kind === "network" && approval.title.trim() !== "" && approval.title !== url && approval.title !== `Fetch ${url}` ? approval.title : null;

  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      {approval.kind === "acp" && <p className="min-w-0 [overflow-wrap:anywhere] text-fg">{approval.title}</p>}
      {approval.kind === "network" && (
        <div className="flex min-w-0 flex-col gap-1.5">
          {host && (
            <p className="flex min-w-0 items-center gap-2 text-fg">
              <Glyph icon={Globe} size={14} className="shrink-0 text-fg-3" />
              <span className="min-w-0 truncate" title={host}>
                {host}
              </span>
            </p>
          )}
          {url && (
            <pre className="octo-code octo-code-surface max-h-24 overflow-auto px-3 py-2 font-mono text-xs leading-5 wrap-anywhere whitespace-pre-wrap">
              {url}
            </pre>
          )}
          {why && <p className="min-w-0 [overflow-wrap:anywhere] text-fg-2">{why}</p>}
        </div>
      )}
      {approval.kind === "memory" && (
        <div className="flex min-w-0 flex-col gap-1.5">
          <div className="flex min-w-0 items-center gap-2 text-xs text-fg-2">
            <Glyph icon={Brain} size={14} className="shrink-0 text-fg-3" />
            <span className="truncate font-medium text-fg">
              {[detail.memory_kind || detail.memory_command || "memory", detail.memory_about].filter(Boolean).join(" · ")}
            </span>
          </div>
          {detail.memory_text && (
            <pre className="octo-code octo-code-surface max-h-36 overflow-auto px-3 py-2 font-sans text-xs leading-5 break-words whitespace-pre-wrap text-fg">
              {detail.memory_text}
            </pre>
          )}
        </div>
      )}
      {detail.command !== undefined && (
        <pre className="octo-code octo-code-surface max-h-40 overflow-auto px-3 py-2 font-mono text-xs leading-5 wrap-anywhere whitespace-pre-wrap">
          <span className="text-fg-3 select-none">$ </span>
          {detail.command}
        </pre>
      )}
      {path && (
        <div className="octo-code-surface flex min-h-7 min-w-0 items-center gap-2 px-3 py-1 font-mono text-xs">
          <span className="min-w-0 truncate" title={`${detail.folder ? `${detail.folder}/` : ""}${detail.path ?? ""}`}>
            {path.dir && <span className="text-fg-3">{path.dir}/</span>}
            <span className="text-fg">{path.name}</span>
          </span>
          {detail.diff && (
            <span className="ml-auto flex shrink-0 items-center gap-1.5 font-sans tabular-nums">
              <span className="text-ok">+{detail.diff.added}</span>
              <span className="text-err">-{detail.diff.removed}</span>
            </span>
          )}
        </div>
      )}
      {approval.kind === "write" && !path && <p className="[overflow-wrap:anywhere] text-fg">{approval.title}</p>}
      {approval.kind === "command" && detail.command === undefined && <p className="[overflow-wrap:anywhere] text-fg">{approval.title}</p>}
    </div>
  );
}

function BotApprovalCard(props: {
  approval: Approval;
  resolution: Resolution | null;
  onResolve(id: string, answer: ApprovalAnswer): Promise<void>;
  onResolved(id: string, resolution: Resolution): void;
}) {
  const { approval, resolution, onResolve, onResolved } = props;
  const deadline = approvalDeadline(approval.created_at, APPROVAL_TIMEOUT_MS);
  const now = useNow(resolution === null && deadline !== null);
  const left = deadline === null ? null : deadline - now;

  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [noteOpen, setNoteOpen] = useState(false);
  const [note, setNote] = useState("");
  const noteId = useId();
  const once = !mayGrantBeyondOnce(useHost().remoteDevice);

  if (resolution || (left !== null && left <= 0)) {
    const resolved: Resolution = resolution ?? { decision: "deny", by: "timeout" };
    const allowed = resolved.decision !== "deny";
    const icon = resolved.by === "timeout" ? Clock : allowed ? Check : X;
    const subject = approval.detail.command ?? approval.detail.path ?? approval.detail.url ?? approval.detail.memory_text ?? approval.title;
    return (
      <div
        role="group"
        aria-label={`${resolutionLabel(resolved, approval)}: ${approval.title}`}
        data-v7-approval={approval.id}
        data-resolved=""
        className="text-sm"
      >
        <Card padding="none">
          <div className="flex h-ctl-md min-w-0 items-center gap-2 px-3">
            <Glyph icon={icon} size={14} className={cn("shrink-0", allowed ? "text-ok" : resolved.by === "timeout" ? "text-warn" : "text-err")} />
            <span className="shrink-0 text-fg-2">{resolutionLabel(resolved, approval)}</span>
            <span className="min-w-0 truncate font-mono text-xs text-fg-3">{subject}</span>
          </div>
        </Card>
      </div>
    );
  }

  const options = (approval.detail.options ?? []).filter((o) => !once || !o.kind.endsWith("_always"));
  const scope = once ? null : turnScopeLabel(approval);
  const disabled = busy !== null;

  const act = async (action: ApprovalAction) => {
    setBusy(action);
    setError(null);
    try {
      const answer = answerFor(action, note);
      await onResolve(approval.id, answer);
      onResolved(approval.id, {
        decision: answer.decision,
        by: "you",
        ...(answer.note ? { note: answer.note } : {}),
      });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const choose = async (option: ApprovalOption) => {
    const key = `option:${option.id}`;
    setBusy(key);
    setError(null);
    try {
      const answer = optionAnswer(option, note);
      await onResolve(approval.id, answer);
      onResolved(approval.id, {
        decision: answer.decision,
        by: "you",
        option: option.label,
        ...(answer.note ? { note: answer.note } : {}),
      });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const allows = options.filter(isAllowOption);
  const rejects = options.filter((o) => !isAllowOption(o));
  const firstAllow = allows[0];

  return (
    <RequestCard
      data-v7-approval={approval.id}
      title={approval.title || approvalCaption(approval)}
      asks={approval.agent_label}
      meta={
        left !== null ? <span className={cn(left < APPROVAL_URGENT_MS ? "text-warn" : "text-fg-3")}>{`Auto-deny in ${formatCountdown(left)}`}</span> : undefined
      }
      primary={
        options.length > 0 ? (
          firstAllow ? (
            <Button variant="primary" size="sm" disabled={disabled} loading={busy === `option:${firstAllow.id}`} onClick={() => void choose(firstAllow)}>
              {firstAllow.label}
            </Button>
          ) : null
        ) : (
          <Button variant="primary" size="sm" disabled={disabled} loading={busy === "allow"} onClick={() => void act("allow")}>
            Allow once
          </Button>
        )
      }
      alternatives={
        <>
          {options.length > 0
            ? allows.slice(1).map((opt) => (
                <Button key={opt.id} variant="quiet" size="sm" disabled={disabled} loading={busy === `option:${opt.id}`} onClick={() => void choose(opt)}>
                  {opt.label}
                </Button>
              ))
            : scope && (
                <Button variant="quiet" size="sm" disabled={disabled} loading={busy === "allow_for_turn"} onClick={() => void act("allow_for_turn")}>
                  {`Allow ${scope} for this request`}
                </Button>
              )}
          <Button
            variant="quiet"
            size="sm"
            icon={MessageSquarePlus}
            aria-expanded={noteOpen}
            aria-controls={noteOpen ? noteId : undefined}
            onClick={() => setNoteOpen((v) => !v)}
          >
            {noteOpen ? "No note" : "Add note"}
          </Button>
        </>
      }
      destructive={
        options.length > 0 ? (
          <>
            {rejects.map((opt) => (
              <Button key={opt.id} variant="danger" size="sm" disabled={disabled} loading={busy === `option:${opt.id}`} onClick={() => void choose(opt)}>
                {opt.label}
              </Button>
            ))}
          </>
        ) : (
          <Button variant="danger" size="sm" disabled={disabled} loading={busy === "deny"} onClick={() => void act("deny")}>
            Deny
          </Button>
        )
      }
      error={error}
    >
      <BotApprovalSubject approval={approval} />
      {noteOpen && (
        <TextArea
          id={noteId}
          aria-label="Note for the bot"
          placeholder="Why, or what to do instead (sent with a denial)"
          rows={2}
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />
      )}
    </RequestCard>
  );
}

function BotInputSchemaCard(props: { request: InputRequest; form: NormalForm; onSubmit(id: string, answer: InputAnswer): Promise<void> }) {
  const { request, form, onSubmit } = props;
  const f = useSchemaForm({
    form,
    onSubmit: async (answer) => {
      await onSubmit(request.id, answer);
    },
    onSkip: async () => {
      await onSubmit(request.id, { skip: true });
    },
  });
  const hasSecret = form.fields.some((x) => x.secret);
  const { attachForm } = f;
  return (
    <form noValidate ref={attachForm} onSubmit={(e) => void f.submit(e)} className="contents">
      <RequestCard
        data-v7-form={request.id}
        title={request.title}
        asks={request.agent_label}
        primary={
          <Button type="submit" variant="primary" size="sm" disabled={f.busy !== null} loading={f.busy === "submit"}>
            {form.submitLabel ?? "Submit"}
          </Button>
        }
        alternatives={
          <Button variant="quiet" size="sm" disabled={f.busy !== null} loading={f.busy === "skip"} onClick={() => void f.skip()}>
            Skip
          </Button>
        }
        error={f.error}
      >
        <div className="flex flex-col gap-3">
          {request.reason && <p className="[overflow-wrap:anywhere] text-fg-2">{request.reason}</p>}
          <SchemaForm form={form} state={f} idPrefix={`bot-form-${request.id}`} />
          {hasSecret && (
            <p className="flex items-start gap-2 text-xs text-fg-3">
              <Glyph icon={Lock} size={14} className="mt-0.5 shrink-0" />
              <span>Secrets are stored locally; the bot only learns that they were provided.</span>
            </p>
          )}
        </div>
      </RequestCard>
    </form>
  );
}

function BotInputCard(props: { request: InputRequest; onSubmit(id: string, answer: InputAnswer): Promise<void> }) {
  const { request, onSubmit } = props;
  const parsed = useMemo(() => formOfRequest(request), [request]);
  const [skipping, setSkipping] = useState(false);
  const [skipErr, setSkipErr] = useState<string | null>(null);

  if (parsed.ok) {
    return <BotInputSchemaCard request={request} form={parsed.form} onSubmit={onSubmit} />;
  }

  return (
    <RequestCard
      data-v7-form={request.id}
      title={request.title}
      asks={request.agent_label}
      alternatives={
        <Button
          variant="secondary"
          size="sm"
          loading={skipping}
          onClick={() => {
            setSkipping(true);
            setSkipErr(null);
            void onSubmit(request.id, { skip: true })
              .catch((e: unknown) => setSkipErr(errorMessage(e)))
              .finally(() => setSkipping(false));
          }}
        >
          Skip
        </Button>
      }
      error={skipErr}
    >
      <p className="text-xs text-fg-2">Unable to render this form ({parsed.reason}). You can skip it to continue.</p>
    </RequestCard>
  );
}

/**
 * Center pane of the Bots Workspace: persistent bot conversation timeline with calendar day dividers,
 * proactive `RoutineRunBadge` headers, inline `HandoffCard` delegations, collapsible tool calls,
 * clickable media thumbnails opening `MediaLightbox`, inline approvals & input forms, and bottom composer.
 */
export function BotThreadView(props: BotThreadViewProps) {
  const {
    bot,
    allBots,
    thread,
    handoffs,
    library,
    computer,
    loading,
    error,
    inspectorOpen,
    showRailToggle,
    draft,
    draftNonce,
    onDraftChange,
    onRefresh,
    onToggleRail,
    onToggleInspector,
    onOpenBot,
    onOpenSettings,
    onOpenComputer,
    onOpenMedia,
  } = props;

  const { bridge } = useApp();
  const scrollRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [resolvedApprovals, setResolvedApprovals] = useState<Record<string, Resolution>>({});

  // Focus composer whenever Inspector's onRunPrompt populates a draft.
  useEffect(() => {
    if (draftNonce === 0) return;
    const el = composerRef.current;
    if (!el) return;
    el.focus();
    const len = el.value.length;
    el.setSelectionRange(len, len);
  }, [draftNonce]);

  const messages = useMemo(() => thread?.messages ?? [], [thread?.messages]);
  const approvals = useMemo(() => thread?.approvals ?? [], [thread?.approvals]);
  const inputs = useMemo(() => thread?.inputs ?? [], [thread?.inputs]);
  const hostProjectId = thread?.host_project_id ?? bot.host_project_id;

  // Scroll to bottom when switching bots or receiving new messages/approvals.
  const lastMessageId = messages[messages.length - 1]?.id ?? 0;
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [bot.id, lastMessageId, approvals.length, inputs.length]);

  const runsByMessageId = useMemo(() => {
    const map = new Map<number, BotRoutineRun>();
    for (const run of thread?.routine_runs ?? []) {
      if (run.turn_message_id !== undefined) map.set(run.turn_message_id, run);
    }
    return map;
  }, [thread?.routine_runs]);

  const mergedHandoffs = useMemo(() => mergeHandoffs(thread?.handoffs ?? [], handoffs), [thread?.handoffs, handoffs]);

  const { handoffsByMessageId, standaloneHandoffs } = useMemo(() => {
    const byMsg = new Map<number, BotHandoff[]>();
    const standalone: BotHandoff[] = [];
    const msgIds = new Set(messages.map((m) => m.id));

    for (const h of mergedHandoffs) {
      let targetMsgId: number | undefined;
      if (h.request_message_id !== undefined && msgIds.has(h.request_message_id)) {
        targetMsgId = h.request_message_id;
      } else if (h.response_message_id !== undefined && msgIds.has(h.response_message_id)) {
        targetMsgId = h.response_message_id;
      } else {
        const hit = messages.find((m) => messageMentionsHandoff(m, h.id));
        if (hit) targetMsgId = hit.id;
      }

      if (targetMsgId !== undefined) {
        const list = byMsg.get(targetMsgId);
        if (list) list.push(h);
        else byMsg.set(targetMsgId, [h]);
      } else {
        standalone.push(h);
      }
    }
    return { handoffsByMessageId: byMsg, standaloneHandoffs: standalone };
  }, [mergedHandoffs, messages]);

  const libraryByMessageId = useMemo(() => {
    const map = new Map<number, BotLibraryItem[]>();
    for (const item of library) {
      if (item.message_id === undefined) continue;
      const list = map.get(item.message_id);
      if (list) list.push(item);
      else map.set(item.message_id, [item]);
    }
    return map;
  }, [library]);

  const mdComponents = useMemo<Components>(
    () => ({
      img: ({ src, alt }) => <LightboxMarkdownImage src={typeof src === "string" ? src : undefined} alt={alt} onOpenMedia={onOpenMedia} />,
    }),
    [onOpenMedia],
  );

  const spokes = useMemo(() => allBots.filter((b) => b.id !== bot.id && !b.hidden), [allBots, bot.id]);
  const mentionPrefix = activeMentionPrefix(draft);
  const matchingMentions = useMemo(() => {
    if (mentionPrefix === null) return [];
    const q = mentionPrefix.toLowerCase();
    return spokes.filter((b) => b.slug.toLowerCase().includes(q) || b.name.toLowerCase().includes(q)).slice(0, 5);
  }, [mentionPrefix, spokes]);

  const handleSend = useCallback(
    async (explicitText?: string) => {
      const text = (explicitText ?? draft).trim();
      if (!text || sending || !bridge.bots) return;
      setSending(true);
      setActionError(null);
      if (explicitText === undefined) onDraftChange("");
      try {
        await bridge.bots.sendMessage(bot.id, text);
        onRefresh();
      } catch (e) {
        setActionError(errorMessage(e));
        if (explicitText === undefined) onDraftChange(text);
      } finally {
        setSending(false);
      }
    },
    [bridge.bots, bot.id, draft, onDraftChange, onRefresh, sending],
  );

  const handleStop = useCallback(async () => {
    if (!bridge.bots || stopping) return;
    setStopping(true);
    setActionError(null);
    try {
      await bridge.bots.stop(bot.id);
      onRefresh();
    } catch (e) {
      setActionError(errorMessage(e));
    } finally {
      setStopping(false);
    }
  }, [bridge.bots, bot.id, onRefresh, stopping]);

  const handleResolveApproval = useCallback(
    async (approvalId: string, answer: ApprovalAnswer) => {
      if (!bridge.resolveApproval) throw new Error("Approval resolution is unavailable on this bridge.");
      await bridge.resolveApproval(hostProjectId, approvalId, answer);
      onRefresh();
    },
    [bridge, hostProjectId, onRefresh],
  );

  const handleSubmitInput = useCallback(
    async (inputId: string, answer: InputAnswer) => {
      if (!bridge.submitInput) throw new Error("Form submission is unavailable on this bridge.");
      await bridge.submitInput(hostProjectId, inputId, answer);
      onRefresh();
    },
    [bridge, hostProjectId, onRefresh],
  );

  const onComposerKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void handleSend();
    }
  };

  const computerState: BotComputerState = computer?.state ?? "idle";
  const compMeta = COMPUTER_STATE_META[computerState];
  const isWorking = bot.state === "working";
  const hasTimelineContent = messages.length > 0 || standaloneHandoffs.length > 0 || approvals.length > 0 || inputs.length > 0;

  return (
    <section
      data-panel="bot-thread"
      data-bot-thread={bot.id}
      aria-label={`${bot.name} thread`}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-clip rounded-xl border border-panel-edge bg-panel shadow-panel contain-inline-size max-sm:rounded-none max-sm:border-0 max-sm:shadow-none phone:rounded-none phone:border-0 phone:shadow-none"
    >
      {/* Top Bar */}
      <header className="flex min-h-ctl-lg shrink-0 items-center gap-2 border-b border-line px-3 py-1.5">
        {showRailToggle && <IconButton icon={PanelLeft} label="Show bots list" size="sm" onClick={onToggleRail} className="-ml-1" />}
        <BotAvatar icon={bot.avatar_icon} color={bot.avatar_color} role={bot.role} size="md" />
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex min-w-0 items-center gap-1.5">
            <h1 className="min-w-0 truncate text-sm font-medium text-fg">{bot.name}</h1>
            <span
              className={cn(
                "shrink-0 rounded-sm px-1.5 py-0.5 text-[11px] leading-none font-medium",
                bot.role === "hub" ? "bg-accent/15 text-accent" : "border border-line bg-raised text-fg-2",
              )}
            >
              {bot.role === "hub" ? "Hub" : "Spoke"}
            </span>
            {isWorking && <StateGlyph state="working" size={12} label />}
            {!isWorking && bot.needs_you && <StateGlyph state="needs" size={12} label />}
          </div>
          {bot.charter && <p className="min-w-0 truncate text-xs text-fg-3">{bot.charter}</p>}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Button
            variant="quiet"
            size="xs"
            onClick={onOpenComputer}
            title={`Shared Computer: ${compMeta.label}`}
            className="gap-1.5 border border-line bg-raised/70 px-2"
          >
            <Glyph icon={Cpu} size={12} className="shrink-0 text-fg-3" />
            <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", compMeta.dot)} />
            <span className={cn("hidden text-xs sm:inline", compMeta.tone)}>{compMeta.label}</span>
          </Button>
          <IconButton
            icon={PanelRight}
            label={inspectorOpen ? "Hide inspector" : "Show inspector"}
            size="sm"
            pressed={inspectorOpen}
            data-toggle-inspector=""
            onClick={onToggleInspector}
          />
          <IconButton icon={Settings} label="Bot settings" size="sm" onClick={onOpenSettings} />
        </div>
      </header>

      {/* Error Notice */}
      {(error || actionError) && (
        <div className="shrink-0 border-b border-line px-4 py-2">
          <Notice
            tone="error"
            action={
              error ? (
                <Button variant="link" size="xs" onClick={onRefresh}>
                  Retry
                </Button>
              ) : undefined
            }
          >
            {actionError ?? error}
          </Notice>
        </div>
      )}

      {/* Persistent Timeline */}
      <ScrollArea ref={scrollRef} gutter="stable" className="min-h-0 flex-1 px-4 py-4 sm:px-6">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-5">
          {loading && !thread && (
            <div className="flex items-center justify-center gap-2 py-12 text-xs text-fg-3">
              <Spinner size="sm" />
              <span>Loading thread…</span>
            </div>
          )}

          {!loading && !hasTimelineContent && (
            <EmptyState title={bot.name} className="py-10">
              <p>{bot.charter || "Start a persistent thread with this bot."}</p>
              {bot.suggested_actions && bot.suggested_actions.length > 0 && (
                <div className="mt-4 flex flex-wrap justify-center gap-1.5">
                  {bot.suggested_actions.map((action) => (
                    <Button
                      key={action.id}
                      variant="secondary"
                      size="sm"
                      title={action.description}
                      onClick={() => {
                        onDraftChange(action.prompt);
                        composerRef.current?.focus();
                      }}
                    >
                      {action.label}
                    </Button>
                  ))}
                </div>
              )}
            </EmptyState>
          )}

          {messages.map((msg, idx) => {
            const prev = idx > 0 ? messages[idx - 1] : undefined;
            const showDivider = !prev || dayKeyOf(prev.created_at) !== dayKeyOf(msg.created_at);
            const routineRun = runsByMessageId.get(msg.id);
            const linkedHandoffs = handoffsByMessageId.get(msg.id) ?? [];
            const linkedLibrary = libraryByMessageId.get(msg.id) ?? [];
            const { toolsByUseId, matchedResultIds } = pairToolCalls(msg.content);

            const markdownText = msg.content
              .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
              .map((b) => b.text)
              .join("\n");

            const extraMedia = linkedLibrary.filter(
              (item) => item.kind === "media" && Boolean(item.preview_url) && !markdownText.includes(item.preview_url ?? ""),
            );
            const extraFiles = linkedLibrary.filter((item) => item.kind !== "media");

            return (
              <div key={msg.id} className="flex flex-col gap-3">
                {showDivider && (
                  <div className="flex items-center gap-3 py-1">
                    <div className="h-px flex-1 bg-line" />
                    <span className="shrink-0 text-xs text-fg-3 tabular-nums">{formatDayDivider(msg.created_at)}</span>
                    <div className="h-px flex-1 bg-line" />
                  </div>
                )}

                {routineRun && (
                  <div className="flex justify-start">
                    <RoutineRunBadge run={routineRun} />
                  </div>
                )}

                {msg.role === "user" && linkedHandoffs.length > 0 && (
                  <div className="flex flex-col gap-2">
                    {linkedHandoffs.map((h) => (
                      <HandoffCard key={h.id} handoff={h} currentBotId={bot.id} onOpenBot={onOpenBot} />
                    ))}
                  </div>
                )}

                {msg.role === "user" ? (
                  <div data-bot-message={msg.id} data-role="user" className="flex flex-col items-end gap-1">
                    <div className="max-w-[85%] rounded-lg border border-line bg-raised px-3.5 py-2.5 text-sm text-fg">
                      {msg.content.map((block, bIdx) => {
                        if (block.type === "text") {
                          return (
                            <p key={bIdx} className="leading-relaxed [overflow-wrap:anywhere] whitespace-pre-wrap">
                              {block.text}
                            </p>
                          );
                        }
                        if (block.type === "image") {
                          return (
                            <div key={bIdx} className="mt-2">
                              <AttachmentThumb projectId={hostProjectId} block={block} onOpenMedia={onOpenMedia} />
                            </div>
                          );
                        }
                        return null;
                      })}
                    </div>
                    <span className="px-1 text-[11px] text-fg-3 tabular-nums">{formatTimeOfDay(msg.created_at)}</span>
                  </div>
                ) : (
                  <article data-bot-message={msg.id} data-role="assistant" className="flex min-w-0 flex-col gap-2">
                    <div className="flex items-center gap-2">
                      <BotAvatar icon={bot.avatar_icon} color={bot.avatar_color} role={bot.role} size="sm" />
                      <span className="text-xs font-medium text-fg">{bot.name}</span>
                      <span className="text-xs text-fg-3 tabular-nums">{formatTimeOfDay(msg.created_at)}</span>
                      {msg.stopped && <span className="rounded-sm bg-raised px-1.5 py-0.5 text-[11px] text-fg-3">Stopped</span>}
                    </div>

                    <div className="flex min-w-0 flex-col gap-2.5 pl-8">
                      {linkedHandoffs.length > 0 && (
                        <div className="flex flex-col gap-2">
                          {linkedHandoffs.map((h) => (
                            <HandoffCard key={h.id} handoff={h} currentBotId={bot.id} onOpenBot={onOpenBot} />
                          ))}
                        </div>
                      )}

                      {msg.content.map((block, bIdx) => {
                        if (block.type === "tool_use") {
                          const entry = toolsByUseId.get(block.id);
                          return entry ? <ToolCallCard key={block.id} entry={entry} /> : null;
                        }
                        if (block.type === "tool_result") {
                          if (matchedResultIds.has(block.tool_use_id)) return null;
                          return (
                            <pre
                              key={bIdx}
                              className="octo-code octo-code-surface max-h-40 overflow-auto rounded-md p-2.5 font-mono text-xs wrap-anywhere whitespace-pre-wrap text-fg-2"
                            >
                              {block.content}
                            </pre>
                          );
                        }
                        if (block.type === "image") {
                          return <AttachmentThumb key={bIdx} projectId={hostProjectId} block={block} onOpenMedia={onOpenMedia} />;
                        }
                        if (block.text.trim().length > 0) {
                          return <Markdown key={bIdx} text={block.text} components={mdComponents} />;
                        }
                        return null;
                      })}

                      {extraMedia.length > 0 && (
                        <div className="flex flex-wrap gap-2 pt-1">
                          {extraMedia.map((item) => {
                            const src = item.preview_url;
                            if (!src) return null;
                            return (
                              <InlineButton
                                key={item.id}
                                onPress={() => onOpenMedia({ src, title: item.title, subtitle: item.path_or_url })}
                                className="flex max-w-56 cursor-pointer flex-col overflow-hidden rounded-md border border-line bg-raised text-left focus-inset transition-colors hover:border-line-strong"
                              >
                                <img src={src} alt={item.title} className="h-32 w-56 bg-window object-cover" />
                                <span className="flex items-center gap-1.5 border-t border-line px-2 py-1 text-xs text-fg-2">
                                  <Glyph icon={Image} size={12} className="shrink-0 text-fg-3" />
                                  <span className="min-w-0 truncate">{item.title}</span>
                                </span>
                              </InlineButton>
                            );
                          })}
                        </div>
                      )}

                      {extraFiles.length > 0 && (
                        <div className="flex flex-wrap gap-1.5 pt-0.5">
                          {extraFiles.map((item) => (
                            <span
                              key={item.id}
                              title={item.path_or_url}
                              className="inline-flex max-w-full items-center gap-1.5 rounded-sm border border-line bg-raised px-2 py-1 text-xs text-fg-2"
                            >
                              <Glyph icon={FileText} size={12} className="shrink-0 text-fg-3" />
                              <span className="truncate font-mono">{item.title}</span>
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  </article>
                )}
              </div>
            );
          })}

          {/* Unlinked Handoffs */}
          {standaloneHandoffs.length > 0 && (
            <div className="flex flex-col gap-2">
              {standaloneHandoffs.map((h) => (
                <HandoffCard key={h.id} handoff={h} currentBotId={bot.id} onOpenBot={onOpenBot} />
              ))}
            </div>
          )}

          {/* Pending Approvals */}
          {approvals.length > 0 && (
            <div className="flex flex-col gap-2.5">
              {approvals.map((approval) => (
                <BotApprovalCard
                  key={approval.id}
                  approval={approval}
                  resolution={resolvedApprovals[approval.id] ?? null}
                  onResolve={handleResolveApproval}
                  onResolved={(id, res) => setResolvedApprovals((prev) => ({ ...prev, [id]: res }))}
                />
              ))}
            </div>
          )}

          {/* Pending Input Requests */}
          {inputs.length > 0 && (
            <div className="flex flex-col gap-2.5">
              {inputs.map((req) => (
                <BotInputCard key={req.id} request={req} onSubmit={handleSubmitInput} />
              ))}
            </div>
          )}

          {/* Working indicator */}
          {isWorking && (
            <div className="flex items-center gap-2 pl-8 text-xs text-fg-2">
              <StateGlyph state="working" size={14} label />
              <span>{`${bot.name} is working…`}</span>
            </div>
          )}
        </div>
      </ScrollArea>

      {/* Bottom Composer */}
      <footer data-bot-composer="" className="shrink-0 border-t border-line px-4 py-3 sm:px-6">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-1.5">
          {matchingMentions.length > 0 && (
            <div className="flex flex-wrap items-center gap-1 rounded-md border border-line bg-raised px-2 py-1.5">
              <span className="px-1 text-xs text-fg-3">Mention spoke:</span>
              {matchingMentions.map((target) => (
                <Button
                  key={target.id}
                  variant="quiet"
                  size="xs"
                  onClick={() => {
                    onDraftChange(applyMention(draft, target.slug));
                    composerRef.current?.focus();
                  }}
                >
                  {`@${target.slug}`}
                </Button>
              ))}
            </div>
          )}

          <div className="flex flex-col gap-2 rounded-lg border border-field-edge bg-raised/60 px-3 pt-2.5 pb-2 transition-colors duration-fast focus-within:border-fg">
            <TextArea
              ref={composerRef}
              variant="bare"
              rows={2}
              aria-label={`Message ${bot.name}`}
              placeholder={`Message ${bot.name}…`}
              value={draft}
              onChange={(e) => onDraftChange(e.target.value)}
              onKeyDown={onComposerKeyDown}
              className="max-h-40 min-h-[2.75rem] leading-5"
            />
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5 text-xs text-fg-3">
                {spokes.length > 0 ? (
                  <span className="truncate">
                    Type <span className="font-mono text-fg-2">@</span> to mention a spoke · Enter to send
                  </span>
                ) : (
                  <span className="truncate">Enter to send · Shift+Enter for newline</span>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {isWorking && (
                  <Button variant="secondary" size="sm" icon={Square} loading={stopping} onClick={() => void handleStop()}>
                    Stop
                  </Button>
                )}
                <IconButton
                  variant="primary"
                  round
                  size="sm"
                  icon={ArrowUp}
                  label={`Send message to ${bot.name}`}
                  disabled={sending || draft.trim().length === 0 || !bridge.bots}
                  onClick={() => void handleSend()}
                />
              </div>
            </div>
          </div>
        </div>
      </footer>
    </section>
  );
}
