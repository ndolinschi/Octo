import type { AccessMode, Folder, MoveToWorktreeResult, ProjectSession, TierPolicy } from "@octo/agent-client";
import { ArrowUp, Clock, Plus, Square } from "lucide-react";
import { GLYPH } from "../primitives/glyphs";
import { flushSync } from "react-dom";
import {
  forwardRef,
  memo,
  lazy,
  Suspense,
  useCallback,
  useDeferredValue,
  useEffect,
  useId,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { cn } from "../../lib/cn";
import { useLatest } from "../../lib/hooks";
import { readyLazy } from "../../lib/readyLazy";
import { registerWarm } from "../../lib/warm";
import { useChatSlots } from "../../state/chatSlots";
import { errorMessage } from "../../lib/format";
import { canForce, refusedProvider } from "../../lib/providers/refusal";
import { Button } from "../primitives/Button";
import { IconButton } from "../primitives/IconButton";
import { Presence } from "../primitives/Presence";
import { withAttachments } from "./attachments";
import type { ComposerMenuHandle, MenuPick } from "./ComposerMenu";
import { findSessionMode, sessionModeNote } from "../../lib/modes";
import { foldersLabel, ModelChip } from "./ComposerChips";
import type { ComposerMode } from "./composerMode";
import type { QueuedMessage } from "./ComposerPills";
import type { ComposerSession } from "./SessionMenu";
import { useAttachments } from "./useAttachments";
import { useImages } from "./useImages";
import { useHost } from "../../state/host";
import type { FileInputHandle } from "../primitives/FileInput";
import { useAgentName } from "./agentName";
import { errorCode as errorCodeOf, structuredError } from "../../lib/format";
import type { SlashMenuHandle } from "./SlashMenu";
import { argsOptional, disabledSlashCommands, OCTO_COMMAND_NAMES, slashQuery, type SlashRow } from "../../lib/slash";
import { preloadSlashRunner, useSlashCommands, useSlashRunner } from "./useSlash";
import { pendingLine } from "../../lib/slashPending";
import { useComposerText, type ComposerDraft } from "./useComposerText";
import { SENDING_NOTICE_MS } from "../../lib/constants";
import { clearStopping, markStopping, STILL_STOPPING_MS, useStopping } from "../../lib/stopping";
import { useTabFlags } from "../../state/tabFlags";
import { useOptionalWorkspace } from "../../state/workspace/WorkspaceProvider";
import { mayNearLimit, plainShaping, plainShapingIncremental, triggerAt } from "../../lib/composerInput";
import type * as SizeModule from "../../lib/messageSize";
import { usePhone } from "../../lib/phone";
import { useNewSession, type StartedSession } from "./useNewSession";
import { useContextShortcut } from "./useContextShortcut";
import { deviceMay, ON_YOUR_COMPUTER } from "../../lib/remoteDevice";
import { INITIAL_HISTORY, stepHistory, type PromptHistoryState } from "../../lib/promptHistory";

const ErrorNotice = lazy(() => import("../shared/ErrorNotice").then((m) => ({ default: m.ErrorNotice })));
const ModelRefusedActions = lazy(() => import("../shared/ModelRefusedActions").then((m) => ({ default: m.ModelRefusedActions })));
const MoveToWorktreeDialog = lazy(() => import("../shared/MoveToWorktreeDialog").then((m) => ({ default: m.MoveToWorktreeDialog })));
const FolderMenu = lazy(() => import("./FolderMenu").then((m) => ({ default: m.FolderMenu })));
const SessionMenu = lazy(() => import("./SessionMenu").then((m) => ({ default: m.SessionMenu })));
/** Parts of the composer that only matter once used load on demand (the initial bundle budget). */
const ComposerMenu = lazy(() => import("./ComposerMenu").then((m) => ({ default: m.ComposerMenu })));
/**
 * The mode and access chips are their own chunks (the entry budget), asked for as soon as this module runs, so they are in
 * when the project's composer first renders and appear with it (`readyLazy`) instead of popping in a beat later.
 */
const modeChip = readyLazy(() => import("./ModeChip").then((m) => m.ModeChip));
const accessChip = readyLazy(() => import("./AccessChip").then((m) => m.AccessChip));
// A failed early fetch is tried again by the chip's own render.
void modeChip.fetch().catch(() => undefined);
void accessChip.fetch().catch(() => undefined);
const ModeChip = modeChip.Component;
const AccessChip = accessChip.Component;
/** The pills band (queued messages, attachments, images, comments) only exists while there is something in it. */
const ComposerPills = lazy(() => import("./ComposerPills").then((m) => ({ default: m.ComposerPills })));
const loadRoutingLine = () => import("./RoutingLine");
const RoutingLine = lazy(() => loadRoutingLine().then((m) => ({ default: m.RoutingLine })));
/** The routing line is the model list's footer: warmed with it (`lib/warm`). */
registerWarm("model", loadRoutingLine);
const SlashMenu = lazy(() => import("./SlashMenu").then((m) => ({ default: m.SlashMenu })));
/** The context gauge shows once the harness reports the context's size (after the project's state loads): warmed after first paint. */
const ContextRing = lazy(() => import("./ContextRing").then((m) => ({ default: m.ContextRing })));
/** The hidden file input behind "Attach file…": its own chunk, fetched with the composer's first render (entry budget). */
const FileInput = lazy(() => import("../primitives/FileInput").then((m) => ({ default: m.FileInput })));
const ComposerHighlight = lazy(() => import("./ComposerHighlight").then((m) => ({ default: m.ComposerHighlight })));

export type ComposerHandle = {
  focus(): void;
  fill(text: string): void;
  /** "Keep editing" on a plan: Plan mode for the next message, and the caret in the text. */ refinePlan(): void;
  /** Files dropped on the conversation: images become chips, text files pills. */
  addFiles(files: File[]): void;
};

export type { ComposerMode };

export type ComposerProps = {
  running: boolean;
  disabledReason: string | null;
  folders: Folder[];
  /** The orchestrator's model or agent (choose rejects to roll back). */
  model: { value: string; title?: string | undefined; unavailable?: boolean; choose(model: string, force?: boolean): Promise<void> } | null;
  /** One quiet line above the box (no API key), with the reason in its tooltip. */
  notice?: { text: string; title?: string } | null;
  /** Decision 49: the folder chip's picker adds the chosen folder to the project. */
  onAddFolder?: ((path: string) => void) | undefined;
  /** The router's tier policy; null without a router. */
  tier: { value: TierPolicy; choose(policy: TierPolicy): Promise<void> } | null;
  /** Null when the harness has no modes. */
  mode?: ComposerMode | null;
  /** v7 permissions mode (Ask before edits / Accept edits / Bypass permissions); null when unified into session modes or not connected. */
  access?: { value: AccessMode; choose(next: AccessMode): Promise<void> } | null;
  /** True when Code Mode (`run_code` sandboxed TypeScript tool) is enabled for this project. */
  codeMode?: boolean;
  /** The session this composer sends to, shown in the "+" menu (with "Move to worktree…" when supported). */
  session?:
    | (ComposerSession & {
        worktree?: { projectId: string; session: ProjectSession; onMoved?(result: MoveToWorktreeResult): void } | undefined;
      })
    | undefined;
  /** The orchestrator's context window, for the meter. */
  context: { used: number | null | undefined; size: number | null | undefined };
  /** Session prompt history (oldest → newest) for multi-step ↑/↓ recall with draft preservation. */
  recentRequests: readonly string[];
  onSend(text: string, opts?: { attachments?: string[] }): Promise<void>;
  /** B12: whether the orchestrator takes images (`false` is said as soon as one is attached). */
  acceptsImages?: boolean | null | undefined;
  onCancel(): Promise<void>;
  /** The harness keeps the queue (`sendOrQueueMessage`): a message written while a turn runs goes through `onSend`, not the local queue. */
  serverQueue?: boolean;
  /** Messages written while a turn runs; sent one by one when it ends. */
  queue: { items: QueuedMessage[]; add(text: string): void; remove(id: string): void };
  /** Keeps an unsent draft across remounts and shares it with the other composer on the same key. */
  draft?: ComposerDraft | undefined;
  /** Pending code comments go out with the next message (which may then have no text). */
  comments?: { count: number; render(open: boolean, setOpen: (open: boolean) => void): ReactNode } | undefined;
  /** Floating over a file view: a shadow instead of the hairline. */
  floating?: boolean;
  /** A popover of the composer opened or closed (the conversation hides "Jump to latest" meanwhile, decision 56). */
  onOverlay?(open: boolean): void;
};

const noCount = () => undefined;

/** P2-6: the size check's own chunk, loaded once a text could be near the body limit. */
const loadSizer = () => import("../../lib/messageSize");

type MenuState = { mode: "button" } | { mode: "inline"; start: number; query: string };

type ComposerInputHandle = {
  getText(): string;
  setText(value: string): void;
  place(value: string, caret?: number): void;
  focus(): void;
  getSelection(): { start: number; end: number };
};

type ComposerInputProps = {
  draft: ComposerDraft | undefined;
  inputId: string;
  labelId: string;
  disabled: boolean;
  placeholder: string;
  commandNames: readonly string[];
  inlineOpen: boolean;
  slashOpen: boolean;
  activeDescendant: string | undefined;
  controlsId: string | undefined;
  onHasTextChange: (hasText: boolean) => void;
  onLargeTextChange: (largeText: string) => void;
  onEdited: () => void;
  onTrigger: (value: string, caret: number) => void;
  onKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => void;
  onPasteFiles: (e: ClipboardEvent<HTMLTextAreaElement>) => void;
  onBlur: () => void;
};

/** Isolates typing state inside the input leaf so keystrokes never re-render ComposerView, chips, or SendButton. */
const ComposerInput = memo(
  forwardRef<ComposerInputHandle, ComposerInputProps>(function ComposerInput(props, handle) {
    const { text, setText, area, place } = useComposerText(props.draft);
    const textRef = useLatest(text);
    const [pastingLong, setPastingLong] = useState(false);
    const [highlightActive, setHighlightActive] = useState(false);
    const longWord = plainShapingIncremental(text) || pastingLong;

    const hasText = text.trim().length > 0;
    const { onHasTextChange, onLargeTextChange } = props;
    useEffect(() => onHasTextChange(hasText), [hasText, onHasTextChange]);

    const nearLimit = mayNearLimit(text);
    useEffect(() => onLargeTextChange(nearLimit ? text : ""), [nearLimit, text, onLargeTextChange]);

    useImperativeHandle(
      handle,
      () => ({
        getText: () => textRef.current,
        setText,
        place,
        focus: () => area.current?.focus(),
        getSelection: () => ({
          start: area.current?.selectionStart ?? textRef.current.length,
          end: area.current?.selectionEnd ?? textRef.current.length,
        }),
      }),
      [textRef, setText, place, area],
    );

    const onKeyDownRef = useLatest(props.onKeyDown);
    const onPasteRef = useLatest(props.onPasteFiles);
    const onBlurRef = useLatest(props.onBlur);

    return (
      /* C6: the top padding sits outside the scrolling text, so a long prompt never scrolls it away. */
      <div data-composer-pad className="relative pt-3 pb-2">
        <div className="relative">
          <Suspense fallback={null}>
            <ComposerHighlight text={text} area={area} commands={props.commandNames} onActiveChange={setHighlightActive} />
          </Suspense>
          <textarea
            id={props.inputId}
            aria-labelledby={props.labelId}
            data-composer-input
            ref={area}
            rows={1}
            value={text}
            data-long-word={longWord || undefined}
            disabled={props.disabled}
            onChange={(e) => {
              props.onEdited();
              setText(e.target.value);
              setPastingLong(false);
              props.onTrigger(e.target.value, e.target.selectionStart);
            }}
            onSelect={(e) => (props.inlineOpen || props.slashOpen) && props.onTrigger(e.currentTarget.value, e.currentTarget.selectionStart)}
            onKeyDown={(e) => onKeyDownRef.current(e)}
            onPaste={(e) => {
              if (!longWord && plainShaping(e.clipboardData.getData("text/plain"))) flushSync(() => setPastingLong(true));
              onPasteRef.current(e);
            }}
            onBlur={() => onBlurRef.current()}
            placeholder={props.placeholder}
            // 7a (ARIA 1.2): the "@" and "/" menus are listboxes driven by aria-activedescendant, so the field is a combobox
            // (aria-expanded is not allowed on a plain textbox; aria-multiline is not allowed on a combobox). A combobox's
            // popup is a listbox by default, so no aria-haspopup.
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={props.inlineOpen || props.slashOpen}
            aria-controls={props.controlsId}
            aria-activedescendant={props.activeDescendant}
            aria-keyshortcuts="Enter Shift+Enter Control+Enter Escape"
            className={cn(
              "octo-composer-input relative block w-full resize-none overscroll-contain bg-transparent px-3 wrap-anywhere placeholder:text-placeholder focus:outline-none focus-visible:shadow-none disabled:cursor-not-allowed disabled:text-fg-3",
              highlightActive ? "text-transparent caret-fg" : "text-fg",
            )}
          />
        </div>
      </div>
    );
  }),
);

/**
 * The composer (decision 62): one container (radius 14, raised, hairline that brightens on focus;
 * no glow, decision 87). Inside: the pills (queued messages, line comments, attached files), the text area
 * (1–10 lines), and the control row — "+", the model / folder / tier chips (labels shed by container width,
 * round 3: narrow: mode, then model, then folder), the context ring and one round button that is Send, Stop, or Queue.
 */
const ComposerView = forwardRef<ComposerHandle, ComposerProps>(function Composer(props, handle) {
  const inputRef = useRef<ComposerInputHandle>(null);
  const [hasText, setHasText] = useState(() => (props.draft?.value.trim().length ?? 0) > 0);
  const [largeText, setLargeText] = useState("");
  const pics = useImages();
  const attach = useAttachments(pics.add);
  const host = useHost();
  const picker = useRef<FileInputHandle>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [errorFields, setErrorFields] = useState<ReturnType<typeof structuredError>>(null);
  const [sending, setSending] = useState(false);
  // A9: a send still unanswered after a moment says so; the bridge times it out (then the notice below offers Retry).
  const [slow, setSlow] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [modelError, setModelError] = useState<{ model: string; message: string; provider?: string } | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [activeOption, setActiveOption] = useState<string | null>(null);
  const [commentsOpen, setCommentsOpen] = useState(false);
  const [chipOpen, setChipOpen] = useState(0);
  // The "+" menu's "Folders" and "Session" entries open their own menu on the "+" (they were chips of the control row).
  const [sub, setSub] = useState<"folders" | "session" | null>(null);
  const [movingWorktree, setMovingWorktree] = useState<{
    projectId: string;
    session: ProjectSession;
    onMoved?(result: MoveToWorktreeResult): void;
  } | null>(null);
  const box = useRef<HTMLFormElement>(null);
  useContextShortcut(box, Boolean(props.context.used && props.context.size));
  const plus = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<ComposerMenuHandle>(null);
  const slashRef = useRef<SlashMenuHandle>(null);
  const [slash, setSlash] = useState<{ query: string } | null>(null);
  const [slashActive, setSlashActive] = useState<string | null>(null);
  const [modelRequest, setModelRequest] = useState<{ n: number; query: string } | undefined>(undefined);
  const tabFlags = useTabFlags();
  const disabledSlash = useMemo(() => disabledSlashCommands(tabFlags), [tabFlags]);
  const slashCommands = useSlashCommands();
  const commandNames = useMemo(
    () => (slashCommands ? slashCommands.octo.map((c) => c.name) : OCTO_COMMAND_NAMES.filter((n) => !disabledSlash.has(n))),
    [slashCommands, disabledSlash],
  );
  const openModel = useCallback((query: string) => setModelRequest((r) => ({ n: (r?.n ?? 0) + 1, query })), []);
  const runSlash = useSlashRunner({ mode: props.mode, openModel });
  const [command, setCommand] = useState<string | null>(null);
  const startNew = useNewSession();
  const [started, setStarted] = useState<StartedSession | null>(null);
  const historyRef = useRef<PromptHistoryState>(INITIAL_HISTORY);
  const slashListId = useId();
  const listId = useId();
  const labelId = useId();
  const inputId = props.floating ? "octo-composer-float" : "octo-composer";
  const slots = useChatSlots();
  const phone = usePhone();
  // G5: Stop answers at once ("Stopping…", here and on the turn's live row) and says what is true if the turn takes long.
  const ownKey = useId();
  const stopKey = useOptionalWorkspace()?.projectId ?? ownKey;
  const stopping = useStopping(stopKey, props.running);
  const [lateFor, setLateFor] = useState<number | null>(null);
  useEffect(() => {
    if (stopping === null) return;
    const t = window.setTimeout(() => setLateFor(stopping), Math.max(0, stopping + STILL_STOPPING_MS - Date.now()));
    return () => window.clearTimeout(t);
  }, [stopping]);
  const stillStopping = stopping !== null && lateFor === stopping;
  const stop = () => {
    if (stopping !== null) return;
    markStopping(stopKey);
    // A refused cancel gives the button back (the turn still runs; pressing again asks again).
    props.onCancel().catch(() => clearStopping(stopKey));
  };

  const modeChoose = props.mode?.choose;
  const addAttachedFiles = attach.add;
  useImperativeHandle(
    handle,
    () => ({
      focus: () => inputRef.current?.focus(),
      fill: (value) => inputRef.current?.place(value),
      addFiles: (files) => addAttachedFiles(files),
      refinePlan: () => {
        void Promise.resolve(modeChoose?.("plan")).catch(() => undefined);
        inputRef.current?.focus();
      },
    }),
    [modeChoose, addAttachedFiles],
  );

  const overlay = menu !== null || slash !== null || commentsOpen || chipOpen > 0 || sub !== null;
  const onOverlay = props.onOverlay;
  useEffect(() => onOverlay?.(overlay), [overlay, onOverlay]);
  useEffect(() => () => onOverlay?.(false), [onOverlay]);
  const onChip = useCallback((open: boolean) => setChipOpen((n) => Math.max(0, n + (open ? 1 : -1))), []);
  // Closing the menu a "+" entry opened gives focus back to the "+", as the chips' menus did to their chip.
  const closeSub = useCallback(() => {
    setSub(null);
    requestAnimationFrame(() => plus.current?.focus());
  }, []);

  const disabled = props.disabledReason !== null;
  const pendingComments = props.comments?.count ?? 0;
  const hasContent = hasText || attach.files.length > 0 || pics.ready.length > 0 || pendingComments > 0;
  const canSend = !disabled && !sending && !pics.busy && hasContent;
  // P2-6: the harness refuses a body over 1 MiB; the size shows near the limit and a longer message is not sent.
  // Counted in a deferred render, off the keystroke (a pass over a 2.4 MB text is ~20 ms).
  const sizedText = useDeferredValue(largeText);
  const large = mayNearLimit(sizedText);
  const [sizer, setSizer] = useState<typeof SizeModule | null>(null);
  useEffect(() => {
    // A failed load leaves no counter; the harness still refuses the body itself.
    if (large && !sizer) void loadSizer().then(setSizer, () => undefined);
  }, [large, sizer]);
  const size = useMemo(() => (large && sizer ? sizer.messageSize(sizedText) : null), [large, sizer, sizedText]);
  /** The refusal of a message too long to send (until the text is edited). */
  const [refused, setRefused] = useState<string | null>(null);
  const refusedRef = useLatest(refused);

  /** Runs an Octo command; one that waits for the model shows its line at once and ignores a second Enter meanwhile. */
  const runOcto = async (name: string, args: string) => {
    if (command !== null) return;
    if (pendingLine(name) === null) {
      await runSlash(name, args);
      return;
    }
    setCommand(name);
    try {
      await runSlash(name, args);
    } finally {
      setCommand(null);
    }
  };

  const outgoing = () => withAttachments((inputRef.current?.getText() ?? "").trim(), attach.files);
  const queue = () => {
    const message = outgoing() || (pics.ready.length ? "See the attached image." : "");
    if (!message || disabled) return;
    props.queue.add(message);
    inputRef.current?.setText("");
    attach.clear();
    pics.clear();
  };
  const submittingRef = useRef(false);
  // Addition 9: `/new <text>` goes to a new session (with its mentions and images); this one gets nothing and keeps working.
  const executeNew = async (args: string, kept: string) => {
    setSlash(null);
    setStarted(null);
    setError(null);
    inputRef.current?.setText("");
    try {
      const result = await startNew(withAttachments(args, attach.files), pics.ready);
      if (result && "failed" in result) {
        inputRef.current?.setText(kept);
        setError(result.failed);
        return;
      }
      attach.clear();
      pics.clear();
      if (result) setStarted(result.started);
    } catch (e) {
      inputRef.current?.setText(kept);
      setError(errorMessage(e));
    }
  };
  const runNew = async (args: string, kept: string) => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    try {
      await executeNew(args, kept);
    } finally {
      submittingRef.current = false;
    }
  };
  const submit = async () => {
    const text = inputRef.current?.getText() ?? "";
    // `hasContent` follows the field one render later: Enter right after a paste must read the field itself, or it is lost.
    if (disabled || sending || pics.busy || !(hasContent || text.trim()) || submittingRef.current) return;
    submittingRef.current = true;
    try {
      // An Octo command typed out in full runs here; an agent's is sent as typed (B11).
      let octo = null;
      if (text.trimStart().startsWith("/")) {
        try {
          octo = await import("../../lib/slashCommands").then((m) => m.octoCommandFor(text, slashCommands, disabledSlash));
        } catch (e) {
          setError(errorMessage(e));
          setErrorCode(errorCodeOf(e));
          setErrorFields(structuredError(e));
          return;
        }
      }
      if (octo?.command.name === "new") {
        await executeNew(octo.args, text);
        return;
      }
      setStarted(null);
      if (octo && attach.files.length === 0) {
        inputRef.current?.setText("");
        setSlash(null);
        await runOcto(octo.command.name, octo.args);
        return;
      }
      // P2-6: a message over the harness's body limit is not sent (a short one never waits for the check).
      const message = outgoing();
      const check = mayNearLimit(message) ? await loadSizer().catch(() => null) : null;
      const big = check?.messageSize(message);
      setRefused(check && big?.over ? check.tooLongText(big.bytes) : null);
      if (big?.over) return;
      if (props.running && !props.serverQueue) {
        queue();
        return;
      }
      setSending(true);
      // Cleared when the send settles, which the bridge's send timeout bounds.
      const timer = window.setTimeout(() => setSlow(true), SENDING_NOTICE_MS);
      setError(null);
      setErrorCode(null);
      setErrorFields(null);
      try {
        // Images only: the harness wants some text with them.
        const body = outgoing() || (pics.ready.length ? "See the attached image." : "");
        await props.onSend(body, pics.ready.length ? { attachments: pics.ready } : undefined);
        inputRef.current?.setText("");
        attach.clear();
        pics.clear();
      } catch (e) {
        // The draft stays in the box (and the chips on the row) so the person can fix it and send again.
        setError(errorMessage(e));
        setErrorCode(errorCodeOf(e));
        setErrorFields(structuredError(e));
      } finally {
        window.clearTimeout(timer);
        setSending(false);
        setSlow(false);
      }
    } finally {
      submittingRef.current = false;
    }
  };

  const slashLatest = useLatest(slash);
  const menuLatest = useLatest(menu);
  const onEdited = useCallback(() => {
    historyRef.current = INITIAL_HISTORY;
    if (refusedRef.current !== null) setRefused(null);
  }, [refusedRef]);

  /** Re-reads the word at the caret: opens, updates or closes the inline menu without re-rendering when unchanged. */
  const syncTrigger = useCallback(
    (value: string, caret: number) => {
      const q = slashQuery(value, caret);
      const curSlash = slashLatest.current;
      if (q === null) {
        if (curSlash !== null) setSlash(null);
      } else {
        if (curSlash?.query !== q) setSlash({ query: q });
        preloadSlashRunner();
        if (menuLatest.current !== null) setMenu(null);
        return;
      }
      // Only the words before the caret are read (P1-5: a pasted megabyte must not be scanned on every keystroke).
      const at = triggerAt(value, caret);
      if (at) {
        setMenu((cur) => (cur?.mode === "inline" && cur.start === at.start && cur.query === at.query ? cur : { mode: "inline", ...at }));
      } else if (menuLatest.current?.mode === "inline") {
        setMenu(null);
      }
    },
    [slashLatest, menuLatest],
  );
  // Closing the button-opened menu gives focus back: Esc to the "+" that opened it (decision 95 b), a pick or a click to the text.
  const closeMenu = useCallback(
    (reason?: "escape") => {
      setMenu((cur) => {
        if (cur?.mode === "button") requestAnimationFrame(() => (reason === "escape" ? plus.current : inputRef.current)?.focus());
        return null;
      });
    },
    [plus],
  );
  const openComments = useCallback(() => setCommentsOpen(true), []);

  const pick = (p: MenuPick) => {
    const inp = inputRef.current;
    const text = inp?.getText() ?? "";
    const sel = inp?.getSelection() ?? { start: text.length, end: text.length };
    const current = menu;
    setMenu(null);
    if ("run" in p) {
      // Inline: the trigger and its query were only a way into the menu.
      if (current?.mode === "inline" && inp) inp.setText(text.slice(0, current.start) + text.slice(sel.start));
      p.run();
      return;
    }
    const caret = sel.start;
    const from = current?.mode === "inline" ? current.start : caret;
    const to = current?.mode === "inline" ? caret : sel.end;
    const before = text.slice(0, from);
    const after = text.slice(to);
    const lead = before && !/\s$/.test(before) ? " " : "";
    // Never two spaces: the pick's trailing space is dropped when a space already follows.
    const insert = /^\s/.test(after) ? p.insert.replace(/\s+$/, "") : p.insert;
    inp?.place(before + lead + insert + after, (before + lead + insert).length + (insert === p.insert ? 0 : 1));
  };

  const chooseSlash = (row: SlashRow, how: "run" | "complete") => {
    setSlash(null);
    // A command that needs an argument, and every agent command, goes into the text to be completed; one whose argument is
    // optional runs on Enter or a click (Tab completes it); the rest run now.
    if (row.group === "agent" || (row.args && !(how === "run" && argsOptional(row)))) {
      inputRef.current?.place(`/${row.name} `);
      return;
    }
    if (row.name === "new") {
      void runNew("", "/new");
      return;
    }
    inputRef.current?.setText("");
    void runOcto(row.name, "");
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (slash && slashRef.current?.onKeyDown(e)) {
      e.preventDefault();
      if (e.key === "Escape") setSlash(null);
      return;
    }
    if (menu?.mode === "inline" && menuRef.current?.onKeyDown(e)) {
      e.preventDefault();
      return;
    }
    // Shift+Tab cycles the mode while the text has focus (parity B3); with the inline menu open Tab belongs to the menu.
    if (e.key === "Tab" && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && props.mode) {
      e.preventDefault();
      props.mode.cycle();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (e.metaKey || e.ctrlKey) {
        if (props.running && !props.serverQueue) queue();
        else void submit();
      } else void submit();
      return;
    }
    if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && props.recentRequests.length > 0) {
      const up = e.key === "ArrowUp";
      const el = e.currentTarget;
      const text = el.value;
      const edge = el.selectionStart === el.selectionEnd && !(up ? text.slice(0, el.selectionStart) : text.slice(el.selectionStart)).includes("\n");
      if (edge && (historyRef.current.index >= 0 || (up && !text))) {
        const next = stepHistory(props.recentRequests, historyRef.current, up ? -1 : 1, text);
        if (next) {
          e.preventDefault();
          historyRef.current = next.state;
          inputRef.current?.place(next.text);
          return;
        }
      }
    }
    if (
      e.key === "Escape" &&
      props.running &&
      !overlay &&
      !e.defaultPrevented &&
      !e.repeat &&
      !e.nativeEvent.isComposing &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.altKey &&
      !e.shiftKey &&
      (typeof document === "undefined" || document.hasFocus())
    ) {
      e.preventDefault();
      stop();
    }
  };

  const model = props.model;
  const chooseModel = (next: string, force?: boolean) => {
    if (!model) return;
    setModelError(null);
    model.choose(next, force).catch((e: unknown) => {
      const provider = canForce(e) ? refusedProvider(e) : undefined;
      setModelError({ model: next, message: errorMessage(e), ...(provider ? { provider } : {}) });
    });
  };
  const inlineOpen = menu?.mode === "inline";
  const onInputBlur = useCallback(() => {
    if (menuLatest.current?.mode === "inline") setMenu(null);
    if (slashLatest.current !== null) setSlash(null);
  }, [menuLatest, slashLatest]);
  const pickHostImages = host.pickImages;
  const pickImage = useCallback(() => {
    if (pickHostImages) void pickHostImages().then(addAttachedFiles, () => undefined);
    else picker.current?.open();
  }, [pickHostImages, addAttachedFiles]);
  const agentName = useAgentName(model?.value);
  const folders = props.folders;
  const sessionProp = props.session;
  const sendTo = useMemo(() => {
    const entries = [{ id: "folders", label: `Folders: ${foldersLabel(folders)}`, icon: GLYPH.files, run: () => setSub("folders") }];
    if (sessionProp && Boolean(sessionProp.onMakeDefault ?? sessionProp.worktree ?? sessionProp.onShowAll)) {
      const label = sessionProp.branch ? `${sessionProp.title} · ${sessionProp.branch}` : sessionProp.title;
      entries.push({ id: "session", label: `Session: ${label}`, icon: GLYPH.sessions, run: () => setSub("session") });
    }
    return entries;
  }, [folders, sessionProp]);
  const action = props.running ? (hasContent ? "queue" : "stop") : "send";
  const activeModeNote = props.mode ? sessionModeNote(props.mode.value, findSessionMode(props.mode.modes, props.mode.value)) : null;
  // The mode, model and folder chips: on the control row, and (direction 7, phone) in the "+" menu, which shows them there only.
  const chips = (
    <>
      {slots?.toolGuard?.()}
      {props.mode && (
        <Suspense fallback={<span aria-hidden className="h-7 w-20 shrink-0 @max-[460px]/composer:w-7" />}>
          <ModeChip
            value={props.mode.value}
            enforcement={props.mode.enforcement}
            modes={props.mode.modes}
            sessionBacked={props.mode.sessionBacked}
            isDefault={props.mode.isDefault}
            onChoose={props.mode.choose}
            onMakeDefault={props.mode.makeDefault ? () => void props.mode?.makeDefault?.().catch(() => undefined) : undefined}
            bare={false}
            disabled={disabled}
            onOpenChange={onChip}
          />
        </Suspense>
      )}
      {props.access && (
        <Suspense fallback={<span aria-hidden className="h-7 w-20 shrink-0 @max-[460px]/composer:w-7" />}>
          <AccessChip
            value={props.access.value}
            onChoose={(next) => void props.access?.choose(next).catch(() => undefined)}
            bare={false}
            disabled={disabled}
            onOpenChange={onChip}
          />
        </Suspense>
      )}
      {model && (
        <ModelChip
          value={model.value}
          title={model.title}
          unavailable={model.unavailable === true}
          {...(props.codeMode ? { codeMode: true } : {})}
          onChoose={chooseModel}
          onChooseUnverified={(value) => chooseModel(value, true)}
          openRequest={modelRequest}
          footer={
            props.tier ? (
              <Suspense fallback={null}>
                <RoutingLine value={props.tier.value} onChoose={(p) => void props.tier?.choose(p).catch(() => undefined)} />
              </Suspense>
            ) : undefined
          }
          bare={false}
          disabled={disabled}
          onOpenChange={onChip}
        />
      )}
      {props.codeMode && (
        <span
          data-code-mode-badge
          title="Code Mode is enabled for this project: tools are invoked through a sandboxed run_code TypeScript tool."
          className="inline-flex h-ctl-xs shrink-0 items-center rounded-full bg-seg-track px-2 font-mono text-xs text-fg-2 shadow-[inset_0_0_0_1px_var(--octo-line)]"
        >
          Code
        </span>
      )}
    </>
  );

  return (
    <div data-composer-wrap>
      {error && (
        <Suspense fallback={null}>
          <ErrorNotice
            fields={errorFields}
            raw={error}
            code={errorCode}
            agent={agentName}
            className="mb-2"
            onRetry={() => void submit()}
            retrying={sending}
            {...(errorCode === "images_unsupported"
              ? {
                  actions: (
                    <Button size="sm" variant="quiet" onClick={pics.clear}>
                      Remove the images
                    </Button>
                  ),
                }
              : {})}
          />
        </Suspense>
      )}
      {refused !== null && (
        <Suspense fallback={null}>
          <ErrorNotice fields={{ message: refused }} className="mb-2" data="too-long" />
        </Suspense>
      )}
      {props.acceptsImages === false && pics.images.length > 0 && !error && (
        <p data-images-unsupported className="mb-2 px-3 text-sm text-fg-3">
          {agentName ?? "This model"} can&apos;t read images, so it would ignore these. Remove them or choose another model.
        </p>
      )}
      {pics.note && (
        <Notice role="status">
          <span className="text-fg-2">{pics.note}</span>
          <Button size="sm" variant="ghost" className="ml-auto" onClick={pics.dismissNote}>
            Dismiss
          </Button>
        </Notice>
      )}
      {modelError && (
        <Notice>
          <span className="text-err">Couldn't switch the model.</span> {modelError.message.replace(/\.$/, "")}. Octo keeps the previous model.
          {modelError.provider ? (
            <Suspense fallback={null}>
              <ModelRefusedActions
                provider={modelError.provider}
                onRetry={() => chooseModel(modelError.model)}
                onForce={() => chooseModel(modelError.model, true)}
              />
            </Suspense>
          ) : (
            <Button size="sm" variant="ghost" className="ml-auto" onClick={() => chooseModel(modelError.model)}>
              Retry
            </Button>
          )}
        </Notice>
      )}
      {props.notice && (
        <p className="mb-2 px-3 text-sm text-fg-3" title={props.notice.title}>
          {props.notice.text}
        </p>
      )}
      {started && (
        // Addition 9: `/new <text>` went to a new session; the view stays here. Open goes there; the line goes with the next send.
        <p role="status" data-new-session className="octo-fade mb-2 flex min-w-0 items-baseline gap-1.5 px-3 text-sm text-fg-3">
          <span className="min-w-0 truncate">
            Started in a new session: <span className="text-fg-2">{started.title}</span>
            {started.waiting && " · Waiting to start"}
          </span>
          <span aria-hidden>·</span>
          <a href={started.href} onClick={() => setStarted(null)} className="touch-hit shrink-0 text-fg underline-offset-2 hover:underline">
            Open
          </a>
        </p>
      )}
      {command !== null && (
        <p role="status" data-command-pending className="octo-fade mb-2 px-3 text-sm text-fg-3">
          {pendingLine(command)}
        </p>
      )}
      {stillStopping && (
        <p role="status" data-still-stopping className="octo-fade mb-2 px-3 text-sm text-fg-3">
          Still stopping — a running command has to finish
        </p>
      )}
      {activeModeNote && <p className="mb-2 px-3 text-sm text-fg-3">{activeModeNote}</p>}
      {attach.note && (
        <Notice>
          <span className="text-fg-2">{attach.note}</span>
          <Button size="sm" variant="ghost" className="ml-auto" onClick={attach.dismissNote}>
            Dismiss
          </Button>
        </Notice>
      )}
      <div className="relative">
        {slash && (
          <Suspense fallback={null}>
            <SlashMenu
              ref={slashRef}
              box={box}
              commands={slashCommands}
              query={slash.query}
              mode={props.mode}
              listId={slashListId}
              onActive={setSlashActive}
              onChoose={chooseSlash}
              onClose={() => setSlash(null)}
            />
          </Suspense>
        )}
        <form
          ref={box}
          data-composer
          data-drop={attach.dragging || undefined}
          data-floating={props.floating || undefined}
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
          onMouseDown={(e) => {
            // A click on the container's padding (or the text box's fixed top padding) still puts the caret in the text.
            if (e.target === e.currentTarget || (e.target instanceof HTMLElement && e.target.hasAttribute("data-composer-pad"))) {
              e.preventDefault();
              inputRef.current?.focus();
            }
          }}
          {...attach.dropProps}
          className={cn("octo-composer @container/composer relative isolate flex flex-col", disabled && "opacity-80")}
        >
          {slots?.queue?.({ onCount: noCount })}
          {(pics.images.length > 0 || attach.files.length > 0 || props.queue.items.length > 0 || pendingComments > 0) && (
            <Suspense fallback={null}>
              <ComposerPills
                images={pics.images}
                onRemoveImage={pics.remove}
                files={attach.files}
                onRemoveFile={attach.remove}
                queue={props.queue.items}
                onUnqueue={props.queue.remove}
                comments={pendingComments > 0 ? props.comments?.render(commentsOpen, setCommentsOpen) : null}
              />
            </Suspense>
          )}
          <label id={labelId} htmlFor={inputId} className="sr-only">
            Message Octo
          </label>
          <ComposerInput
            ref={inputRef}
            draft={props.draft}
            inputId={inputId}
            labelId={labelId}
            disabled={disabled}
            placeholder={props.disabledReason ?? (phone ? "Ask anything" : "Ask anything, @ to mention a file")}
            commandNames={commandNames}
            inlineOpen={inlineOpen}
            slashOpen={slash !== null}
            activeDescendant={slash ? (slashActive ?? undefined) : inlineOpen && activeOption ? activeOption : undefined}
            controlsId={slash ? slashListId : inlineOpen ? listId : undefined}
            onHasTextChange={setHasText}
            onLargeTextChange={setLargeText}
            onEdited={onEdited}
            onTrigger={syncTrigger}
            onKeyDown={onKeyDown}
            onPasteFiles={attach.onPaste}
            onBlur={onInputBlur}
          />
          <div data-composer-row className="box-content flex h-7 min-w-0 items-center gap-1 px-1.5 pb-2">
            <IconButton
              ref={plus}
              icon={Plus}
              label="Attach, mention or run"
              title="Attach, mention or run ( / or @ )"
              aria-haspopup="listbox"
              aria-expanded={menu?.mode === "button"}
              pressed={menu?.mode === "button"}
              disabled={disabled}
              onClick={() => setMenu((m) => (m?.mode === "button" ? null : { mode: "button" }))}
            />
            {chips}
            <span data-composer-spacer className="min-w-0 flex-1" />
            {props.context.used && props.context.size ? (
              <Suspense fallback={null}>
                <ContextRing used={props.context.used} size={props.context.size} />
              </Suspense>
            ) : null}
            {size?.near && (
              <span data-composer-size data-over={size.over || undefined} className={cn("px-1 text-xs tabular-nums", size.over ? "text-err" : "text-fg-3")}>
                {size.label}
              </span>
            )}
            {slow && (
              <span role="status" className="px-1 text-xs text-fg-3">
                Sending…
              </span>
            )}
            {stopping !== null && action === "stop" && (
              <span role="status" className="px-1 text-xs text-fg-3">
                Stopping…
              </span>
            )}
            {/* Remote access: no Send (or Stop) on a device that may not use it; the field says why, this says where it changes. */}
            {deviceMay(host.remoteDevice, action === "stop" ? "stop" : "send") ? (
              <SendButton
                action={action}
                stopping={stopping !== null}
                enabled={action === "stop" ? !disabled && stopping === null : canSend && !size?.over}
                onStop={stop}
              />
            ) : (
              <span data-composer-note className="shrink-0 px-1 text-xs text-fg-3">
                {ON_YOUR_COMPUTER}
              </span>
            )}
          </div>
        </form>
      </div>
      <Suspense fallback={null}>
        <FileInput ref={picker} label="Attach files" multiple onFiles={attach.add} />
      </Suspense>
      <Presence show={menu !== null} exitMs={0}>
        {menu && (
          <Suspense fallback={null}>
            <ComposerMenu
              ref={menuRef}
              anchor={menu.mode === "button" ? plus : box}
              box={box}
              query={menu.mode === "inline" ? menu.query : null}
              listId={listId}
              onActive={setActiveOption}
              pendingComments={pendingComments}
              onOpenComments={openComments}
              onPickImage={pickImage}
              onPick={pick}
              onClose={closeMenu}
              chips={chips}
              sendTo={sendTo}
            />
          </Suspense>
        )}
      </Presence>
      <Suspense fallback={null}>
        {sub === "folders" && <FolderMenu anchor={plus} folders={props.folders} onAdd={props.onAddFolder} onClose={closeSub} onOpenChange={onChip} />}
        {sub === "session" && props.session && (
          <SessionMenu
            anchor={plus}
            session={{
              ...props.session,
              onMoveToWorktree: props.session.worktree
                ? () => {
                    const wt = props.session?.worktree;
                    if (wt) setMovingWorktree(wt);
                  }
                : undefined,
            }}
            onClose={closeSub}
          />
        )}
        {movingWorktree && (
          <MoveToWorktreeDialog
            projectId={movingWorktree.projectId}
            session={movingWorktree.session}
            onClose={() => setMovingWorktree(null)}
            {...(movingWorktree.onMoved ? { onMoved: movingWorktree.onMoved } : {})}
          />
        )}
      </Suspense>
    </div>
  );
});

/** Memoised: the conversation around it re-renders as the reader scrolls past turns and on every project event. */
export const Composer = memo(ComposerView);

function Notice({ children, role = "alert" }: { children: ReactNode; role?: "alert" | "status" }) {
  return (
    <div role={role} className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 px-3 text-sm text-fg-2">
      {children}
    </div>
  );
}

const SEND = {
  send: { icon: ArrowUp, label: "Send (Enter)" },
  queue: { icon: Clock, label: "Queue: sends after the current reply (Enter)" },
  stop: { icon: Square, label: "Stop (Esc)" },
} as const;
const STOPPING_LABEL = "Stopping… waiting for the current step to finish";

/** One 28px round button: Send (dim while empty), Stop while working, Queue while working with text (decision 62). */
function SendButton({ action, enabled, stopping, onStop }: { action: "send" | "queue" | "stop"; enabled: boolean; stopping: boolean; onStop(): void }) {
  const { icon } = SEND[action];
  // A phone has no Esc key or Enter shortcut to name.
  const phone = usePhone();
  const named = action === "stop" && stopping ? STOPPING_LABEL : SEND[action].label;
  const label = phone ? named.replace(/ \((Esc|Enter)\)$/, "") : named;
  const solid = enabled && action !== "stop";
  return (
    <IconButton
      icon={icon}
      label={label}
      round
      variant={solid ? "primary" : "quiet"}
      type={action === "stop" ? "button" : "submit"}
      onClick={action === "stop" ? onStop : undefined}
      disabled={!enabled}
      data-action={action}
      data-stopping={(action === "stop" && stopping) || undefined}
      className={cn(!solid && (action === "stop" && !stopping ? "bg-active text-fg" : action !== "stop" ? "bg-seg-track text-fg-3" : undefined))}
    />
  );
}
