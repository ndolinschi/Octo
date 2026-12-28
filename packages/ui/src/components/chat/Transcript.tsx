import { errorFieldsOf, type Agent, type ErrorFields, type Message, type PlanEntry, type TurnOutcome } from "@octo/agent-client";
import { Check, Copy, History } from "lucide-react";
import { RESTORE_LABEL, restoreName } from "../../lib/rewind";

import { markSteered } from "../../lib/v7/steer";
import { lazy, memo, Suspense, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { cn } from "../../lib/cn";
import { timeAgo } from "../../lib/format";
import { formatSeparator, needsSeparator } from "../../lib/timeSeparator";
import { guessOneLine, promptShape, rememberPromptShape } from "../../lib/promptShape";
import { promptSource, promptSourceCopy } from "../../lib/promptSource";
import { useCopy } from "../../lib/hooksMore";
import { splitComments } from "../../lib/comments";
import { splitDesignNotes } from "../../lib/browser/designNotes";
import { buildTurns, promptText, type ToolUse, type Turn, type TurnEnd } from "../../lib/transcript";
import { compactionSlots, keepsEmptyTurn, stepState, turnDurationMs, turnFailureText, turnHead, turnWarning, type StoredEnding } from "../../lib/turnEnding";
import type { StoredEndingLookup } from "../../lib/storedEndings";
import { useStopping } from "../../lib/stopping";
import { hasLongWord } from "../../lib/composerInput";
import { useAppBridge } from "../../state/app";
import { useSessionScope } from "../../state/session";
import { useProject } from "../../state/project";
import { useAgentHasStreaming, useAgentHasThinking, useAgentStreaming, useAgentThinking } from "../../state/streamStore";
import { Button } from "../primitives/Button";
import { IconButton } from "../primitives/IconButton";
import { useTurnLine } from "./useTurnLine";
import { useAgentName } from "./agentName";
import { providerIdOf, useLoginHint } from "./loginHint";
import { LazyMarkdown as Markdown, markdownPart } from "./LazyMarkdown";
import { readyLazy, usePartsReady } from "../../lib/readyLazy";
import { turnSig, useTurnWindow } from "./useTurnWindow";
/** Code comments sent with a prompt render with the first such prompt (their own chunk). */
/** The failed or stopped turn's notice: its own chunk (error mapping, notice, retry), warmed after first paint. */
const turnBanner = readyLazy(() => import("./TurnBanner").then((m) => m.TurnBanner));
export const TurnBanner = turnBanner.Component;
import { Notice } from "../primitives/Notice";
import { PluginSlot } from "../shared/PluginSlot";
const ErrorNotice = lazy(() => import("../shared/ErrorNotice").then((m) => ({ default: m.ErrorNotice })));
const PlanList = lazy(() => import("./LivePanels").then((m) => ({ default: m.PlanList })));
const ThinkingRow = lazy(() => import("./LivePanels").then((m) => ({ default: m.ThinkingRow })));
const PromptImages = lazy(() => import("./PromptImages").then((m) => ({ default: m.PromptImages })));
const SentComments = lazy(() => import("./SentComments").then((m) => ({ default: m.SentComments })));
const SentDesignNotes = lazy(() => import("./SentDesignNotes").then((m) => ({ default: m.SentDesignNotes })));
/** The plan card loads with the first plan (parity B3). */
const compactedMarker = readyLazy(() => import("./CompactedMarker").then((m) => m.CompactedMarker));
const CompactedMarker = compactedMarker.Component;
const PlanForTurn = lazy(() => import("./PlanCard").then((m) => ({ default: m.PlanForTurn })));
/** Decision 99: a part (below) so a project shown for the first time lays its turns out with their "N files changed" lines. */
const turnChanges = readyLazy(() => import("./TurnChanges").then((m) => m.TurnChanges));
const TurnChanges = turnChanges.Component;

/** Plan cards are looked for under this many of the newest requests (a plan belongs to the newest plan turn). */
const PLAN_TURNS = 5;

/** Tool lines and delegation cards: their own chunks, fetched right after the first paint with the Markdown chunk (`AppShell`). */
const toolGroup = readyLazy(() => import("./ToolGroup").then((m) => m.ToolGroup));
const delegationGroup = readyLazy(() => import("./DelegationGroup").then((m) => m.DelegationGroup));
const ToolGroup = toolGroup.Component;
const DelegationGroup = delegationGroup.Component;
/** A long conversation mounts its turns once these are in, so each turn is laid out once, complete (no shift on open). */
const TURN_PARTS = [markdownPart, toolGroup, delegationGroup, turnChanges, turnBanner, compactedMarker];
// Decision 99: fetched with this chunk (warmed after first paint), so a project first shown from Home lays its turns out at once.
for (const part of TURN_PARTS) void part.fetch().catch(() => undefined);
import { TranscriptContext, useTranscript, type ToolResult, type TranscriptCtx } from "./transcriptContext";
import { cycleTranscriptView, useTranscriptView } from "../../lib/transcriptView";
import { proseClass } from "../primitives/Prose";
import { ActivityLine, useBatched } from "./LiveActivity";
import { ActivityRow } from "./ActivityRow";

const EMPTY_STOPPED_IDS: ReadonlySet<number> = new Set();

function itemMessageId(key: string): number {
  const dot = key.indexOf(".");
  return Number(dot < 0 ? key : key.slice(0, dot));
}

const promptLineHeights: { regular: number | null; compact: number | null } = {
  regular: null,
  compact: null,
};

function promptLineHeight(el: HTMLElement, compact: boolean): number {
  const key = compact ? "compact" : "regular";
  const cached = promptLineHeights[key];
  if (cached !== null) return cached;
  const lh = parseFloat(getComputedStyle(el).lineHeight);
  promptLineHeights[key] = lh;
  return lh;
}

/** Memoised: the conversation re-renders on scroll (pinned prompt, jump button); the transcript need not. */
export const Transcript = memo(function Transcript(props: {
  agent: Agent;
  messages: Message[];
  now: number;
  /** This conversation is the one being watched: its live indicator may animate. */
  watched: boolean;
  speaker: string;
  promptAuthor: string;
  hideFirstPrompt?: boolean;
  /** Parity B3: "Keep editing" on a plan card; absent for a sub-agent (plans belong to the orchestrator's requests). */
  onKeepEditing?: (() => void) | undefined;
  /** Parity B5: opens the rewind dialog for a request; absent when the bridge cannot rewind. */
  onRewind?: ((messageId: number) => void) | undefined;
  /** Sessions tab: a pane narrower than the conversation's floor (smaller type, tighter bubbles, time-only reply meta). */
  density?: "compact" | undefined;
  /** Sessions tab: a delegation row's "Open session" selects the agent's session in place (else it opens the Sessions tab). */
  onOpenSession?: ((agentId: string) => void) | undefined;
  /** Decision 101: takes the reader to the "needs you" card at the end of the conversation (a run card links there). */
  revealNeeds?: (() => void) | undefined;
  /** Whether the agent's message list has completed its initial load (used to gate live-enter animation). */
  loaded?: boolean;
}) {
  const { agent, messages, now } = props;
  const loaded = props.loaded ?? true;
  const viewMode = useTranscriptView();
  useEffect(() => {
    const reset = () => {
      promptLineHeights.regular = null;
      promptLineHeights.compact = null;
    };
    window.addEventListener("resize", reset);
    if ("fonts" in document && typeof document.fonts.addEventListener === "function") {
      document.fonts.addEventListener("loadingdone", reset);
    }
    return () => {
      window.removeEventListener("resize", reset);
      if ("fonts" in document && typeof document.fonts.removeEventListener === "function") {
        document.fonts.removeEventListener("loadingdone", reset);
      }
    };
  }, []);
  useEffect(() => {
    if (!props.watched) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "o") {
        e.preventDefault();
        cycleTranscriptView();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [props.watched]);
  const { state, steered, projectId, running: projectRunning } = useProject();
  const sessionId = useSessionScope()?.sessionId ?? state.sessions.currentId ?? null;
  // G5: the person pressed Stop and the harness has not ended the turn yet.
  const stopping = useStopping(projectId, projectRunning) !== null;
  // Isolate token-level streaming re-renders inside StreamingReply; Transcript only tracks whether a stream exists.
  const hasStreaming = useAgentHasStreaming(agent.id);
  const plan = state.plan[agent.id] ?? null;
  const stoppedIds = useMemo(() => {
    let set: Set<number> | null = null;
    for (const m of messages) {
      if (m.stopped) (set ??= new Set()).add(m.id);
    }
    return set ?? EMPTY_STOPPED_IDS;
  }, [messages]);
  const running = agent.status === "running";
  const turns = useMemo(() => buildTurns(messages), [messages]);
  // Only newly appended turns after initial transcript load get the subtle live-enter transition (never history loads or tab switches).
  const baselineRef = useRef<{ agentId: string; settled: boolean; keys: Set<string> } | null>(null);
  if (baselineRef.current?.agentId !== agent.id) {
    baselineRef.current = { agentId: agent.id, settled: loaded, keys: new Set(loaded ? turns.map((t) => t.key) : []) };
  } else if (!baselineRef.current.settled && loaded) {
    baselineRef.current.settled = true;
    for (const t of turns) baselineRef.current.keys.add(t.key);
  }
  const initialTurnKeys = baselineRef.current.settled ? baselineRef.current.keys : null;
  // Parity B6: the user messages that landed in a running turn (named by `message.steered`) say so.
  const steeredAt = useMemo(
    () =>
      markSteered(
        steered,
        turns.map((t) => (t.prompt ? promptText(t.prompt) : "")),
      ),
    [steered, turns],
  );

  const results = useMemo(() => {
    const map = new Map<string, ToolResult>();
    for (const m of messages) {
      for (const b of m.content) {
        if (b.type === "tool_result") map.set(b.tool_use_id, b);
      }
    }
    return map;
  }, [messages]);

  const ctx = useMemo<TranscriptCtx>(
    () => ({
      results,
      agentRunning: running,
      now,
      density: props.density === "compact" ? "compact" : "regular",
      viewMode,
      onOpenSession: props.onOpenSession,
      revealNeeds: props.revealNeeds,
    }),
    [results, running, now, props.density, viewMode, props.onOpenSession, props.revealNeeds],
  );

  const isOrchestrator = agent.parent_id === null;
  const lastTurn = isOrchestrator ? state.lastTurn : null;
  const lastPrompt = turns[turns.length - 1]?.prompt ?? null;
  // B4: how each request ended as the harness stored it, so a stopped turn reads the same after a reload as it did live.
  // The sessions the conversation's messages were stored in (a transcript can show an earlier session's turns too).
  const messageSessions = useMemo(() => {
    const seen = new Set<string>();
    for (const m of messages) {
      if (m.session_id) seen.add(m.session_id);
    }
    if (seen.size === 0) return "";
    if (seen.size === 1) return seen.values().next().value ?? "";
    return [...seen].sort().join(" ");
  }, [messages]);
  const { lookup: storedEndingOf, settled: endingsSettled } = useStoredEndings(
    isOrchestrator && !running,
    `${turns.length}:${state.lastTurn?.status ?? ""}`,
    messageSessions,
  );
  const storedLast = isOrchestrator ? storedEndingOf(lastPrompt) : undefined;
  const markers = state.compactions[agent.id];
  const slots = useMemo(
    () =>
      compactionSlots(
        turns.map((t) => t.prompt?.id ?? null),
        markers ?? [],
      ),
    [turns, markers],
  );
  // A completed turn can carry a `warning:` error (an ACP orchestrator that runs without harness tools): a quiet notice.
  // A failed turn shows from the live event, or after a reload from the orchestrator's own state (failed, or an error
  // that is not a warning: an ACP orchestrator that could not start). Its login hint comes along when the agent has one.
  // NEW-5: a send that fails clears `lastTurn` before the harness answers; the latest request's own live outcome stays.
  const lastOutcome = lastTurn ?? (isOrchestrator && lastPrompt ? state.turnOutcomes[lastPrompt.id] : undefined) ?? null;
  // NEW-1: without an error of its own (the agent row's is gone after a reload), a failed turn says what it holds itself.
  const lastTurnItems = turns[turns.length - 1];
  type Failure = { status: "failed" | "cancelled"; error: string | null } & ErrorFields;
  const withOwnReason = (f: Failure): Failure & { fromStep: boolean } => {
    const own = f.status === "failed" && !f.error && lastTurnItems ? turnFailureText(lastTurnItems, ctx.results) : null;
    return { ...f, error: f.error ?? own, fromStep: own !== null };
  };
  const failure =
    lastOutcome && lastOutcome.status !== "completed"
      ? withOwnReason({ status: lastOutcome.status, error: lastOutcome.error, ...errorFieldsOf(lastOutcome) })
      : isOrchestrator && (agent.status === "failed" || (agent.error && !turnWarning(agent.error)))
        ? // NEW-1: the agent row's error, else the stored one (the row can come back without it), before the turn's own step.
          withOwnReason(
            agent.error
              ? {
                  status: "failed" as const,
                  // The row keeps no action; the stored failure of the same turn has it (the Retry a live failure shows).
                  ...(storedLast?.error === agent.error ? storedLast.fields : {}),
                  error: agent.error,
                  ...(agent.error_hint ? { hint: agent.error_hint } : {}),
                }
              : { status: "failed" as const, error: storedLast?.error ?? null, ...storedLast?.fields },
          )
        : !lastTurn && (storedLast?.status === "cancelled" || storedLast?.status === "failed")
          ? withOwnReason({ status: storedLast.status, error: storedLast.error ?? null, ...storedLast.fields })
          : null;
  // A stop inside the first second (or with no known time) leaves the turn without its "Stopped after 8s" head.
  const lastStart = lastPrompt?.created_at ?? (turns.length === 1 ? agent.started_at : null);
  const lastMs = turnDurationMs(lastStart ? Date.parse(lastStart) : null, {
    live: false,
    lastAt: lastTurnItems?.lastAt ?? null,
    finishedAt: agent.finished_at,
    stored: storedLast,
  });
  const headless = !(lastMs !== null && lastMs >= 1000);
  const usageLine = useTurnLine(agent, isOrchestrator, running);
  const login = useLoginHint(isOrchestrator && failure ? agent.model : null);
  const bridge = useAppBridge();
  const recheck = useCallback(async () => {
    const id = providerIdOf(agent.model);
    // "Check again" loads its module on the first press.
    const ready = id ? await import("../../lib/providers/recheck").then((m) => m.recheckAgent(bridge, id)).catch(() => false) : false;
    login.recheck();
    return ready;
  }, [agent.model, bridge, login]);
  const agentName = useAgentName(agent.model);
  const warning =
    isOrchestrator && !running ? turnWarning(lastTurn?.status === "completed" ? lastTurn.error : agent.status !== "failed" ? agent.error : null) : null;
  const noticeFields =
    isOrchestrator && !running
      ? lastTurn?.status === "completed" && lastTurn.notice
        ? lastTurn.notice
        : warning
          ? { message: warning, ...(agent.error_hint ? { hint: agent.error_hint } : {}) }
          : null
      : null;
  // Finished turns only show minutes-old times; a coarse clock lets them skip the per-second tick.
  const minute = Math.floor(now / 60_000) * 60_000;
  // P1-6: only the turns near the viewport are mounted (and none before the Markdown chunk is in, so each lays out once).
  const partsReady = usePartsReady(TURN_PARTS);
  const { root: turnsRoot, observe, isMounted, heightAt } = useTurnWindow(agent.id, turns, partsReady);
  // An unmounted turn's element is reused while its height holds: the transcript re-renders on every streamed delta, and
  // creating hundreds of placeholder elements each time was most of that render.
  const [shellKey] = useState(() => ({}));
  const shell = (turn: Turn, i: number) => {
    const height = heightAt(i);
    const sig = turnSig(turn);
    let mine = shells.get(shellKey);
    if (!mine) shells.set(shellKey, (mine = new Map<string, Shell>()));
    const hit = mine.get(turn.key);
    if (hit?.height === height && hit.sig === sig && hit.shown === partsReady) return hit.el;
    // Until the turn parts are in, every turn is a placeholder of estimated height (empty to the eye) pinned to the end; the
    // turns then mount at their real heights. Shown, those empty boxes counted as moving content (a 0.16 layout shift at 4x
    // CPU with the Markdown chunk late); hidden, the turns appear where they are.
    const el = (
      <section
        key={turn.key}
        ref={observe}
        data-turn-id={turn.prompt?.id}
        data-turn-key={turn.key}
        style={{ height }}
        className={partsReady ? undefined : "invisible"}
      >
        <FindText turn={turn} />
      </section>
    );
    mine.set(turn.key, { height, sig, shown: partsReady, el });
    return el;
  };

  return (
    <TranscriptContext.Provider value={ctx}>
      {/* NEW-4: until the stored endings are in (the first read only, at most ENDINGS_WAIT_MS) the turns are laid out but not
          shown, so no row changes under the reader and no placeholder is seen being replaced. */}
      <div ref={turnsRoot} className={cn("flex flex-col gap-8", !endingsSettled && "invisible")}>
        {turns.map((turn, i) => {
          if (!isMounted(i)) return shell(turn, i);
          const last = i === turns.length - 1;
          const hidePrompt = props.hideFirstPrompt && i === 0;
          const started = turn.prompt?.created_at ?? (i === 0 ? agent.started_at : null);
          const prev = turns[i - 1];
          const separator =
            isOrchestrator && turn.prompt && needsSeparator(prev ? (prev.lastAt ?? prev.prompt?.created_at ?? null) : null, turn.prompt.created_at);
          // An earlier turn keeps its own ending (several can fail in a row); the newest one's is the banner below. A reply
          // cut by a stop is marked even when the ending was not seen live.
          const cut = stoppedIds.size > 0 && turn.items.some((it) => stoppedIds.has(itemMessageId(it.key)));
          const stored = isOrchestrator ? storedEndingOf(turn.prompt) : undefined;
          const ended: TurnOutcome | null =
            !isOrchestrator || last
              ? null
              : ((turn.prompt ? state.turnOutcomes[turn.prompt.id] : undefined) ??
                (stored ? { status: stored.status, error: stored.error ?? null, ...stored.fields } : cut ? { status: "cancelled", error: null } : null));
          // How the turn ended, for its head row and its steps (a stopped turn's interrupted call reads "stopped").
          const end: TurnEnd =
            last && running
              ? null
              : !last
                ? (ended?.status ?? (cut ? "cancelled" : null))
                : isOrchestrator
                  ? (lastTurn?.status ?? failure?.status ?? stored?.status ?? (cut ? "cancelled" : null))
                  : agent.status === "failed" || agent.status === "cancelled"
                    ? agent.status
                    : cut
                      ? "cancelled"
                      : null;
          const liveEnter = initialTurnKeys !== null && !initialTurnKeys.has(turn.key);
          // Layout containment: a turn mounting above this one moves it, and a contained turn moves with its painted content
          // (only its offset changes) instead of being painted again; scrolling a long conversation repainted every mounted
          // turn below each mount. No turn content is fixed, overflows its section vertically or stacks over the pinned prompt.
          return (
            <section
              key={turn.key}
              ref={observe}
              data-turn-id={turn.prompt?.id}
              data-turn-key={turn.key}
              data-turn-mounted
              data-live-enter={liveEnter || undefined}
              className="flex flex-col gap-4 contain-layout contain-style"
            >
              {slots.get(i)?.map((m) => (
                <Suspense key={`c${m.upto_message_id}`} fallback={null}>
                  <CompactedMarker marker={m} />
                </Suspense>
              ))}
              {separator && turn.prompt && <TimeSeparator at={turn.prompt.created_at} now={minute} />}
              {turn.prompt && !hidePrompt && (
                <UserPrompt
                  text={promptText(turn.prompt)}
                  content={turn.prompt.content}
                  author={props.promptAuthor}
                  external={!isOrchestrator}
                  steered={steeredAt.has(i)}
                  source={promptSource(turn.prompt.command)}
                />
              )}
              <AssistantTurn
                turn={turn}
                speaker={props.speaker}
                live={last && running}
                stopping={last && running && stopping}
                watched={props.watched}
                agentId={agent.id}
                hasStreaming={last && hasStreaming}
                plan={last && running ? plan : null}
                startedAt={started}
                finishedAt={last ? agent.finished_at : null}
                stored={stored}
                now={last ? now : minute}
                end={end}
                footer={isOrchestrator}
                projectId={projectId}
                sessionId={sessionId}
                usage={last ? usageLine : null}
                // R2 checkpoints: "Restore to here" under a reply cuts the request after it (none after the newest reply).
                restoreTo={isOrchestrator && props.onRewind ? turns[i + 1]?.prompt?.id : undefined}
                restoreBusy={running}
                onRestore={props.onRewind}
              />
              {props.onKeepEditing && turn.prompt && i >= turns.length - PLAN_TURNS && !(last && running) && (
                <Suspense fallback={null}>
                  <PlanForTurn turnId={turn.prompt.id} onKeepEditing={props.onKeepEditing} />
                </Suspense>
              )}
              {/* C5: a stopped earlier turn says so once, in its head; only a failure keeps its notice. */}
              {ended?.status === "failed" && (
                <Suspense fallback={null}>
                  {/* NEW-1: the stored error (code, message, hint) wins; else the turn's own last error, else "This request failed." */}
                  <TurnBanner
                    status={ended.status}
                    error={ended.error ?? turnFailureText(turn, ctx.results)}
                    fromStep={!ended.error}
                    retryText={turn.prompt ? promptText(turn.prompt) : null}
                    retryCommand={turn.prompt?.command}
                    fields={errorFieldsOf(ended)}
                    agent={agentName}
                    historical
                  />
                </Suspense>
              )}
            </section>
          );
        })}
        {turns.length === 0 && running && (
          <AssistantTurn
            turn={{ key: "pending", prompt: null, items: [], lastAt: null }}
            speaker={props.speaker}
            live
            watched={props.watched}
            agentId={agent.id}
            hasStreaming={hasStreaming}
            plan={plan}
            startedAt={agent.started_at}
            now={now}
          />
        )}
        {slots.get(turns.length)?.map((m) => (
          <Suspense key={`c${m.upto_message_id}`} fallback={null}>
            <CompactedMarker marker={m} />
          </Suspense>
        ))}
        {noticeFields && (
          <div data-turn-warning className="-mt-2">
            <Suspense fallback={null}>
              <ErrorNotice tone="info" fields={noticeFields} raw={`warning: ${noticeFields.message}`} agent={agentName} />
            </Suspense>
          </div>
        )}
        {failure?.status === "cancelled" && !running && (
          // C5: the head already says "Stopped after 8s"; the notice keeps only what to do next (and "Stopped" without one).
          // UX-26: a status line (glyph, 12px, role=status), not body text that reads like part of the answer.
          <div data-turn-outcome="cancelled" className="octo-fade">
            <Notice tone="info">{headless ? "Stopped. " : ""}Send a message to continue.</Notice>
          </div>
        )}
        {failure?.status === "failed" && !running && (
          <Suspense fallback={null}>
            <TurnBanner
              status={failure.status}
              error={failure.error}
              fromStep={failure.fromStep}
              retryText={lastPrompt ? promptText(lastPrompt) : null}
              retryCommand={lastPrompt?.command}
              fields={{
                ...failure,
                ...(failure.hint || !login.hint ? {} : { hint: login.hint }),
                ...(failure.action || !login.hint ? {} : { action: "recheck_provider" as const }),
              }}
              agent={agentName}
              providerId={providerIdOf(agent.model)}
              onCheck={recheck}
            />
          </Suspense>
        )}
      </div>
    </TranscriptContext.Provider>
  );
});

/**
 * Orients in a long-lived conversation (decision 18): a centred 12px line before a request after a pause. Polish step 3, C7:
 * the one marker style of the transcript (meta text centred on a hairline), shared with the compacted / rewound marker and
 * "New session started"; 32 above (between turns) and 16 below (to the request).
 */
function TimeSeparator({ at, now }: { at: string; now: number }) {
  return (
    <div data-time-sep className="flex h-4 items-center gap-3 text-xs text-fg-3 tabular-nums">
      <span aria-hidden className="h-px flex-1 bg-line" />
      <time dateTime={at} title={new Date(at).toLocaleString()}>
        {formatSeparator(at, now)}
      </time>
      <span aria-hidden className="h-px flex-1 bg-line" />
    </div>
  );
}

/**
 * A turn that is not mounted keeps its text for the browser's find, laid out by nothing (`hidden="until-found"`, set through the
 * ref: an engine without it treats the attribute as plain `hidden`). A match mounts the turn (`useTurnWindow`).
 */
const FindText = memo(function FindText({ turn }: { turn: Turn }) {
  const text = useMemo(
    () => [turn.prompt ? promptText(turn.prompt) : "", ...turn.items.flatMap((it) => (it.kind === "text" ? [it.text] : []))].filter(Boolean).join("\n\n"),
    [turn],
  );
  return <div ref={untilFound}>{text}</div>;
});

function untilFound(el: HTMLDivElement | null) {
  el?.setAttribute("hidden", "until-found");
}

/** Prompts longer than eight lines collapse, with a toggle to read them in full; code comments show as cards. */
const UserPrompt = memo(function UserPrompt({
  text: raw,
  content,
  author,
  external,
  steered,
  source,
}: {
  text: string;
  /** The prompt message's blocks (a stable array: a filtered copy made each render re-rendered every prompt on every delta). */
  content: Message["content"];
  author: string;
  external: boolean;
  steered: boolean;
  source: ReturnType<typeof promptSource>;
}) {
  const sourced = source ? promptSourceCopy(source, raw) : null;
  const displayRaw = sourced?.text || raw;
  const { prose: withoutComments, comments } = useMemo(() => splitComments(displayRaw), [displayRaw]);
  const { prose: text, notes: designNotes } = useMemo(() => splitDesignNotes(withoutComments), [withoutComments]);
  const images = useMemo(() => content.filter((b) => b.type === "image"), [content]);
  // P1-5: a pasted log's long word is set without kerning, or every layout of the transcript re-shapes it for seconds.
  const longWord = useMemo(() => hasLongWord(text), [text]);
  const compact = useTranscript().density === "compact";
  const box = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  // The measured shape is the starting guess when the turn mounts again (the turn window remounts turns as the reader
  // scrolls); a first mount guesses from the text. A right guess makes the measuring below a no-op; a wrong one is corrected
  // before the first paint as before, so the guess changes the cost of a mount (one layout instead of two), never what shows.
  const [overflows, setOverflows] = useState(() => promptShape(text)?.overflows ?? false);
  // The bubble's shape: one line of prose and nothing else is a pill; anything taller keeps the large radius.
  const [oneLine, setOneLine] = useState(() => promptShape(text)?.oneLine ?? guessOneLine(text));
  const id = useId();

  useLayoutEffect(() => {
    const el = box.current;
    if (!el || expanded) return;
    let lastW = -1;
    let lastH = -1;
    const check = () => {
      // Hidden (a background tab): no box to measure; keep the shape it had.
      const h = el.clientHeight;
      if (h === 0) return;
      const w = el.clientWidth;
      if (w === lastW && h === lastH) return;
      lastW = w;
      lastH = h;
      const shape = { overflows: el.scrollHeight > h + 1, oneLine: h <= promptLineHeight(el, compact) * 1.5 };
      rememberPromptShape(text, shape);
      setOverflows(shape.overflows);
      setOneLine(shape.oneLine);
    };
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [text, expanded, compact]);

  const hasCards = comments.length > 0 || designNotes.length > 0;

  return (
    <div data-prompt data-source={sourced && source !== "autopilot" ? source : undefined} className="relative">
      {/* The bubble's meta (who sent it, that it landed mid-reply) sits above it, outside the fill, in the meta tone. */}
      {external ? (
        <div className="mb-1 text-xs text-fg-3">From {author}</div>
      ) : sourced ? (
        <div data-autopilot={source === "autopilot" || undefined} data-prompt-source={source} className="mb-1 text-xs text-fg-3">
          {sourced.label}
        </div>
      ) : (
        <span className="sr-only">{author}: </span>
      )}
      {steered && (
        <div data-steered className="mb-1 text-xs text-fg-3">
          Sent while Octo was working
        </div>
      )}
      <div
        data-bubble
        data-one-line={(oneLine && !external && !steered && !source && images.length === 0 && !hasCards) || undefined}
        data-has-cards={hasCards || undefined}
        // R2 (owner's addition 10): the shape, padding and fill are the request bubble's block in styles.css (the raised tone, E1).
        className={cn("transition-[box-shadow] duration-slow forced-colors:border", compact ? "text-sm" : "text-base")}
      >
        {text && (
          <div
            ref={box}
            id={id}
            data-long-word={longWord || undefined}
            className={cn("wrap-anywhere whitespace-pre-wrap", !expanded && "line-clamp-8", hasCards && "px-2 pt-1")}
          >
            {text}
          </div>
        )}
        {text && (overflows || expanded) && (
          <Button
            variant="quiet"
            size="xs"
            aria-expanded={expanded}
            aria-controls={id}
            onClick={() => setExpanded((x) => !x)}
            className={cn("mt-1", !hasCards && "-ml-2")}
          >
            {expanded ? "Show less" : "Show more"}
          </Button>
        )}
        {images.length > 0 && (
          <Suspense fallback={null}>
            <PromptImages blocks={images} />
          </Suspense>
        )}
        {comments.length > 0 && (
          <div className={cn((text || images.length > 0) && "mt-2")}>
            <Suspense fallback={null}>
              <SentComments comments={comments} />
            </Suspense>
          </div>
        )}
        {designNotes.length > 0 && (
          <div className={cn((text || comments.length > 0 || images.length > 0) && "mt-2")}>
            <Suspense fallback={null}>
              <SentDesignNotes notes={designNotes} />
            </Suspense>
          </div>
        )}
      </div>
    </div>
  );
});

const StreamingReply = memo(function StreamingReply({ agentId, className }: { agentId: string; className: string }) {
  // Decision 55 e: streamed text is coalesced smoothly onto display frames without re-rendering Transcript or earlier turns.
  const text = useBatched(useAgentStreaming(agentId));
  if (!text) return null;
  return <Markdown text={text} className={className} streaming fileLinks />;
});

const LiveThinkingRow = memo(function LiveThinkingRow({ agentId, after }: { agentId: string; after: boolean }) {
  const text = useBatched(useAgentThinking(agentId));
  return <ThinkingRow text={text} after={after} />;
});

const AssistantTurn = memo(function AssistantTurn(props: {
  turn: Turn;
  speaker: string;
  live: boolean;
  /** G5: Stop was pressed; the live row says "Stopping…" until the turn ends. */
  stopping?: boolean;
  watched: boolean;
  agentId: string;
  hasStreaming: boolean;
  plan: PlanEntry[] | null;
  startedAt: string | null;
  /** The agent's `finished_at`, for its latest turn: where a stopped or failed turn's time ends (B4). */
  finishedAt?: string | null | undefined;
  /** The turn's stored exchange (its duration), when the harness has one. */
  stored?: StoredEnding | undefined;
  now: number;
  /** How the turn ended (null while it runs or when unknown). */
  end?: TurnEnd;
  footer?: boolean;
  projectId?: string | null | undefined;
  sessionId?: string | null | undefined;
  /** "model · in / out" of the newest finished turn (decision 86 d). */
  usage?: string | null;
  /** R2 checkpoints: the request after this reply, which "Restore to here" cuts; none for the newest reply. */
  restoreTo?: number | undefined;
  /** Octo is working: the restore is refused (409), so the action says so instead of opening the dialog. */
  restoreBusy?: boolean;
  onRestore?: ((messageId: number) => void) | undefined;
}) {
  const { turn, live, hasStreaming } = props;
  const ctx = useTranscript();
  const compact = ctx.density === "compact";
  // Polish step 3, C1: a finished turn's tool rows fold under its "Worked for…" head; null = the default (open only when a step failed).
  const [stepsOpen, setStepsOpen] = useState<boolean | null>(null);
  const hasThinking = useAgentHasThinking(live ? props.agentId : "");
  const empty = turn.items.length === 0 && !hasStreaming && !hasThinking;
  const start = props.startedAt ? Date.parse(props.startedAt) : null;
  const ms = turnDurationMs(start, { live, lastAt: turn.lastAt, finishedAt: props.finishedAt, stored: props.stored });
  const worked = ms !== null && ms >= 1000 ? ms : null;
  const ending = props.end ?? null;
  const toolUses: ToolUse[] = [];
  let firstReply: string | null = null;
  let replyParts: string[] | null = null;
  for (const item of turn.items) {
    if (item.kind === "tools") {
      for (const u of item.uses) toolUses.push(u);
    } else if (item.kind === "text") {
      if (firstReply === null) firstReply = item.text;
      else {
        replyParts ??= [firstReply];
        replyParts.push(item.text);
      }
    }
  }
  // 3: a turn a restart interrupted (its stored exchange says so): the calls the interruption closed read "interrupted".
  const interrupted = props.stored?.interrupted === true && ending === "failed";
  const steps = toolUses.map((u) => stepState(ctx.results.get(u.id), ctx.agentRunning, ending, interrupted));
  // Open by default when a step failed or was stopped (the head of a stopped turn shows what the stop cut).
  const showSteps = worked === null || (stepsOpen ?? steps.some((s) => s === "error" || s === "stopped"));
  const head = worked === null ? null : turnHead(ending, worked, steps, props.stored);
  // G13: a head that changes after it was first shown (a live turn ending, a stop confirmed) comes in with the calm fade;
  // one that mounts as it is (a turn scrolled into view) does not.
  const [firstHead] = useState(() => head?.label ?? null);
  const headChanged = head !== null && head.label !== firstHead;
  // R5-3: a turn stopped (or failed) before it wrote anything keeps its head after a reload ("Stopped after 9s"): the
  // harness stores no message for it, only its exchange, so without this the turn vanished and its duration with it.
  if (empty && !live && !keepsEmptyTurn(head)) return null;
  const reply = replyParts !== null ? replyParts.join("\n\n") : (firstReply ?? "");
  // The newest step row above, when it already says what the activity line would: a streaming thinking row (nothing after it), a running tool group.
  const lastItem = turn.items[turn.items.length - 1];
  const currentStep: "thinking" | "tool" | null = hasStreaming
    ? null
    : lastItem === undefined
      ? hasThinking
        ? "thinking"
        : null
      : lastItem.kind === "tools" && lastItem.uses.some((u) => stepState(ctx.results.get(u.id), ctx.agentRunning, ending, interrupted) === "running")
        ? "tool"
        : null;
  // Decision 101: while the turn waits on the round of agents it just started, their run cards right above say what the wait
  // consists of; the "Waiting on A, B" line under them would say it a second time.
  const waitingOnRound = live && lastItem?.kind === "delegations" && lastItem.uses.some((u) => !ctx.results.has(u.id));
  const prose = proseClass(compact ? "compact" : "reading");
  return (
    // Decision 91j: blocks of a reply (prose, cards) sit 16 apart (12 in the Sessions tab), step rows 8, and the meta line is tight to its reply.
    <article
      aria-label={`${props.speaker} response`}
      className={cn(
        "flex flex-col [&>:is([data-activity-row],[data-thinking],[data-activity])+:is([data-activity-row],[data-thinking],[data-activity])]:-mt-2",
        compact ? "gap-3" : "gap-4",
      )}
    >
      {head && (
        // C1: the head of the turn's activity, in the steps' own row and glyph column; it opens and folds the tool rows.
        // It says how the turn ended: done, stopped ("Stopped after 8s") or failed; a failed step inside keeps its own tone.
        // Balance pass: its words are dim (fg-3), one step under the summary row that says what was done.
        <ActivityRow
          key={headChanged ? head.label : "head"}
          data="head"
          {...(headChanged ? { className: "octo-fade" } : {})}
          state={head.state}
          verb={<span className="text-fg-3 tabular-nums">{head.label}</span>}
          {...(toolUses.length > 0 ? { expands: true, open: showSteps, onOpenChange: setStepsOpen } : {})}
        />
      )}
      <Suspense fallback={null}>
        {live && props.plan && <PlanList entries={props.plan} />}
        {live && <LiveThinkingRow agentId={props.agentId} after={turn.items.length > 0 || hasStreaming} />}
      </Suspense>
      {turn.items.map((item) => {
        if (item.kind === "text") return <Markdown key={item.key} text={item.text} className={prose} fileLinks />;
        if (item.kind === "tools" && !showSteps) return null;
        return (
          <Suspense key={item.key} fallback={null}>
            {item.kind === "tools" ? (
              <ToolGroup uses={item.uses} end={ending} interrupted={interrupted} />
            ) : (
              <DelegationGroup uses={item.uses} live={live} end={ending} interrupted={interrupted} />
            )}
          </Suspense>
        );
      })}
      {hasStreaming && <StreamingReply agentId={props.agentId} className={prose} />}
      {live && props.stopping && <ActivityRow data="stopping" className="octo-fade" state="running" still={!props.watched} verb="Stopping…" />}
      {live && !props.stopping && !waitingOnRound && (
        <ActivityLine agentId={props.agentId} agentName={props.speaker} startedAt={start} watched={props.watched} current={currentStep} />
      )}
      {props.footer && !live && turn.prompt && (
        <Suspense fallback={null}>
          <TurnChanges turnId={turn.prompt.id} />
        </Suspense>
      )}
      {props.footer && !live && reply && turn.lastAt && (
        <TurnFooter
          reply={reply}
          at={turn.lastAt}
          now={props.now}
          usage={props.usage ?? null}
          compact={compact}
          restore={
            props.restoreTo !== undefined && props.onRestore && turn.prompt
              ? { to: props.restoreTo, name: restoreName(promptText(turn.prompt)), busy: props.restoreBusy === true, run: props.onRestore }
              : null
          }
        />
      )}
      {props.footer && !live && (turn.prompt !== null || reply.length > 0) && (
        <PluginSlot
          name="chat.turn.footer"
          context={{
            slot: "chat.turn.footer",
            turnId: turn.prompt?.id ?? null,
            projectId: props.projectId ?? null,
            sessionId: props.sessionId ?? null,
            data: {
              agentId: props.agentId,
              usage: props.usage ?? null,
              turnKey: turn.key,
              replyLength: reply.length,
            },
          }}
        />
      )}
    </article>
  );
});

/** Placeholder elements of each transcript (by an object it holds), by turn key and content signature. */
type Shell = { height: number; sig: string; shown: boolean; el: ReactElement };
const shells = new WeakMap<object, Map<string, Shell>>();

const NO_ENDINGS: StoredEndingLookup = () => undefined;

/**
 * B4: each request's ending as the harness stored it (the current session's exchanges: stopped, failed or completed, and how
 * long it worked), read when no turn runs and again when one ends (`refresh`). Nothing without project sessions. The lookup
 * (`lib/storedEndings`) is its own chunk, fetched with the session.
 */
function useStoredEndings(enabled: boolean, refresh: string, messageSessions: string): { lookup: StoredEndingLookup; settled: boolean } {
  const bridge = useAppBridge();
  const { projectId, state, kept } = useProject();
  // The conversation's own session (decision 96), else the project's default one.
  const sessionId = useSessionScope()?.sessionId ?? state.sessions.currentId;
  // Decision 99: what the last read found (this project shown before) paints at once; the read below brings it up to date.
  const known = sessionId ? kept.endings.get(sessionId) : undefined;
  const [lookup, setLookup] = useState<StoredEndingLookup>(() => known ?? NO_ENDINGS);
  // NEW-4: the first answer (or its failure, or the wait running out) lets the turns mount, so a turn's head is laid out once
  // with its stored ending instead of changing ("Stopped after…") under the reader. Later reads never hold the turns back.
  const [loaded, setLoaded] = useState(known !== undefined);
  // A conversation opened while it works (or without sessions) mounts at once and is never held back later (a turn ending).
  const [unneeded] = useState(() => !enabled || !sessionId || !bridge.getSession);
  useEffect(() => {
    if (!enabled || !sessionId || !bridge.getSession) return;
    let alive = true;
    // Settled even when this read is left behind (a turn started meanwhile: a new session's first request is sent while its
    // empty conversation reads its endings), or the turns would stay held back for good.
    const done = () => setLoaded(true);
    const wait = window.setTimeout(done, ENDINGS_WAIT_MS);
    // NEW-1: this session's exchanges first, then those of any other session whose messages the transcript shows.
    const others = messageSessions.split(" ").filter((id) => id && id !== sessionId);
    const getSession = bridge.getSession;
    const read = (id: string) => getSession(projectId, id).then((d) => d.exchanges);
    Promise.all([read(sessionId), Promise.all(others.map((id) => read(id).catch(() => []))), import("../../lib/storedEndings")])
      .then(
        ([own, rest, m]) => {
          const next = m.storedEndingLookup(own, ...rest);
          kept.endings.set(sessionId, next);
          if (alive) setLookup(() => next);
        },
        // Unreadable: the turns keep what the transcript itself says.
        () => undefined,
      )
      .finally(done);
    return () => {
      alive = false;
      window.clearTimeout(wait);
    };
  }, [enabled, sessionId, bridge, projectId, refresh, messageSessions, kept]);
  return { lookup, settled: loaded || unneeded };
}

/** How long the turns wait for the stored endings before they mount without them. */
const ENDINGS_WAIT_MS = 800;

/**
 * Muted row under a finished orchestrator reply: copy it, when it finished, and the usage. Every segment is `whitespace-nowrap`
 * (the time never breaks as "3d / ago"); the usage shows while the reply is pointed at or focused (always on touch) and gives
 * way first (ellipsis from the right). `compact` (a narrow pane) keeps
 * the time only and puts the usage in its tooltip.
 */
function TurnFooter({
  reply,
  at,
  now,
  usage,
  compact,
  restore,
}: {
  reply: string;
  at: string;
  now: number;
  usage: string | null;
  compact: boolean;
  restore: { to: number; name: string; busy: boolean; run(messageId: number): void } | null;
}) {
  const [copied, copy] = useCopy();
  const when = new Date(at).toLocaleString();
  return (
    <div
      data-turn-footer
      title={compact && usage ? `${when} · ${usage}` : undefined}
      className="-mt-2 -ml-1 flex h-6 min-w-0 items-center gap-1.5 text-xs text-fg-3"
    >
      <IconButton icon={copied ? Check : Copy} label={copied ? "Copied" : "Copy reply"} size="xs" className="shrink-0" onClick={() => copy(reply)} />
      <span data-turn-meta className="flex min-w-0 items-center gap-1.5">
        <time dateTime={at} title={when} className="shrink-0 whitespace-nowrap tabular-nums">
          {timeAgo(at, now)}
        </time>
        {usage && !compact && (
          <span data-turn-usage className="min-w-0 truncate whitespace-nowrap tabular-nums">
            <span aria-hidden data-turn-sep>
              {"· "}
            </span>
            {usage}
          </span>
        )}
      </span>
      {restore && (
        // R2 checkpoints: at the reply's right, its text on the "Open changes" edge above (-mr-2). Always shown under a reply
        // that changed files, on hover or focus under one that did not (styles.css, `[data-restore]`). While Octo works the
        // harness refuses a restore: the action stays and says why instead of opening the dialog.
        <Button
          variant="quiet"
          size="xs"
          icon={History}
          data-restore
          aria-label={restore.name}
          aria-disabled={restore.busy || undefined}
          title={restore.busy ? "Octo is still working… Stop it or wait, then restore." : "Restore the session to the end of this reply"}
          onClick={() => !restore.busy && restore.run(restore.to)}
          className="-mr-2 ml-auto shrink-0 text-fg-3 hover:text-fg aria-disabled:opacity-60"
        >
          {RESTORE_LABEL}
        </Button>
      )}
    </div>
  );
}
