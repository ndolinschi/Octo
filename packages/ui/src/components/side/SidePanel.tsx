import { BridgeError, type SideMessage } from "@octo/agent-client";
import { useQuietOpen } from "../../lib/quietFocus";
import { ArrowUp, Eraser, Pin, Square } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { cn } from "../../lib/cn";
import { errorMessage } from "../../lib/format";
import { PANEL_COLUMN } from "../../lib/panelColumn";
import { useBatched, useLatest } from "../../lib/hooks";
import { useStickToBottom } from "../../lib/useStickToBottom";
import { settingsHref } from "../../lib/route";
import { useAppBridge } from "../../state/app";
import { useProject } from "../../state/project";
import { useSidePending, useStreamStore } from "../../state/streamStore";
import { toolTab } from "../../state/workspace/layout";
import { onSideQuestion, takeSideQuestion } from "../../state/workspace/sideStart";
import { SIDE_PINNED } from "../../state/workspace/tabMemory";
import { useTabMemory } from "../../state/workspace/useTabMemory";
import { useOptionalWorkspace } from "../../state/workspace/WorkspaceProvider";
import { Button } from "../primitives/Button";
import { FloatRoom } from "../primitives/floatRoom";
import { IconButton } from "../primitives/IconButton";
import { Notice } from "../primitives/Notice";
import { Panel, PanelEmpty } from "../primitives/Panel";
import { proseClass } from "../primitives/Prose";
import { ScrollArea } from "../primitives/ScrollArea";
import { SkeletonList } from "../primitives/Skeleton";
import { Spinner } from "../primitives/Status";
import { TextField } from "../primitives/TextField";
import { Markdown } from "../shared/Markdown";
import { ModelPicker } from "../shared/ModelPicker";
import { PanelPurpose } from "../shared/PanelPurpose";

const TAB = toolTab("side");
/** The input's id: `Ctrl/Cmd+;` and the "+" picker focus it when the pane opens. */
export const SIDE_INPUT_ID = "octo-side-input";

const STARTERS = ["What is happening right now?", "Why did it pick these agents?", "What changed in this project today?"];

type Exchange = { id: string; question: SideMessage | null; answer: SideMessage | null };

/** Questions and answers paired by `side_id`, oldest first. */
function exchanges(messages: readonly SideMessage[]): Exchange[] {
  const byId = new Map<string, Exchange>();
  const out: Exchange[] = [];
  for (const m of [...messages].sort((a, b) => a.id - b.id)) {
    let ex = byId.get(m.side_id);
    if (!ex) {
      ex = { id: m.side_id, question: null, answer: null };
      byId.set(m.side_id, ex);
      out.push(ex);
    }
    if (m.role === "user") ex.question = m;
    else ex.answer = m;
  }
  return out;
}

/** "Connect a provider" goes to Settings → Providers (parity B13 rule 3: one button, never an environment-variable instruction). */
function connectProvider() {
  window.location.hash = settingsHref("providers");
}

/**
 * Decision 40 and parity B13 — the side question: a disposable conversation about the project that never enters the
 * orchestrator's history. The question, the answer (it streams, with the agent's live activity and thinking) and the
 * input share one column on the panel frame (P5, polish step 5: `Panel`, title "Side question", Keep and Clear at the
 * right of its header), left aligned on the frame's text edge at every width, so their edges line up. The input
 * carries a small model control that writes `models.side` and a Stop while an answer is in flight. With nothing able to
 * answer it says so in one `Notice` with a "Connect a provider" button. "Keep" pins the conversation, so closing the tab
 * does not clear it (the workspace clears an unpinned one).
 */
export function SidePanel() {
  const { projectId } = useProject();
  return <SidePanelBody key={projectId} />;
}

function SidePanelBody() {
  const bridge = useAppBridge();
  const { projectId, project, state, askSide, loadSide, clearSide, update } = useProject();
  const streamStore = useStreamStore();
  const ws = useOptionalWorkspace();
  const side = state.side;
  const [pinned, setPinned] = useTabMemory(TAB, SIDE_PINNED, false);
  const input = useRef<HTMLInputElement>(null);
  const submittingRef = useRef(false);
  const [text, setText] = useState("");
  const [asked, setAsked] = useState<string | null>(null);
  const [sendError, setSendError] = useState<{ message: string; code: string | null } | null>(null);
  const [modelError, setModelError] = useState<string | null>(null);
  const [load, setLoad] = useState<"loading" | "ok" | "error">("loading");
  const list = useMemo(() => exchanges(side.messages), [side.messages]);
  const getPendingSideId = useCallback(() => streamStore.getSidePending()?.side_id ?? null, [streamStore]);
  const pendingSideId = useSyncExternalStore(streamStore.subscribeSidePending, getPendingSideId, getPendingSideId);
  const hasPending = pendingSideId !== null;
  const shown = ws ? ws.isVisible(TAB) : true;
  const { ref: scroller, onScroll, restick } = useStickToBottom<HTMLDivElement>([list.length, pendingSideId], true, shown);
  useLayoutEffect(() => {
    if (shown) restick();
  }, [shown, restick]);

  const loadSideRef = useLatest(loadSide);
  useEffect(() => {
    let alive = true;
    loadSideRef.current().then(
      () => alive && setLoad("ok"),
      () => alive && setLoad("error"),
    );
    return () => {
      alive = false;
    };
  }, [projectId, loadSideRef]);

  const clear = () => {
    // The Clear button goes away with the answers: focus goes to the input, where the next question is typed (B1 family).
    input.current?.focus();
    setAsked(null);
    setSendError(null);
    setModelError(null);
    void clearSide().catch(() => undefined);
  };
  const ask = async (q: string) => {
    const question = q.trim();
    if (!question || streamStore.getSidePending() !== null || submittingRef.current) return;
    submittingRef.current = true;
    setAsked(question);
    setSendError(null);
    setText("");
    try {
      await askSide(question);
    } catch (e) {
      setText((cur) => cur || question);
      setSendError({ message: errorMessage(e), code: e instanceof BridgeError ? e.code : null });
    } finally {
      submittingRef.current = false;
    }
  };
  const askRef = useLatest(ask);
  useEffect(() => {
    if (load === "loading") return;
    const runQueued = () => {
      const q = takeSideQuestion(projectId);
      if (q) void askRef.current(q);
    };
    runQueued();
    return onSideQuestion(runQueued);
  }, [projectId, load, askRef]);
  const stop = () => {
    // A failure to stop shows as the answer carrying on; the harness's stop is a plain 204.
    void bridge.stopSide?.(projectId).catch(() => undefined);
  };
  const chooseModel = (model: string) => {
    setModelError(null);
    update({ models: { side: model } }).catch((e: unknown) => setModelError(`Couldn't change the side model: ${errorMessage(e)}. Choose it again.`));
  };

  const noProvider = (side.error?.code === "no_provider" && !hasPending) || sendError?.code === "no_provider";
  const failed = side.error && !hasPending && side.error.code !== "no_provider" ? side.error : null;
  const empty = load !== "loading" && list.length === 0 && !hasPending && load !== "error" && !failed && !noProvider;
  const showList = list.length > 0 || hasPending || load === "loading" || load === "error" || failed || noProvider;
  const working = hasPending;
  const sideFallback = project?.models.orchestrator.startsWith("acp:") ? project.models.orchestrator : project?.models.fast;
  const sideModel = project ? project.models.side || sideFallback || "" : null;

  // B4.3: focus the dock moves here on opening draws no ring until the first key or press.
  const quiet = useRef<HTMLDivElement>(null);
  useQuietOpen(quiet);
  return (
    <div ref={quiet} data-side className="h-full min-h-0">
      <Panel
        name="side"
        title="Side question"
        lead={<PanelPurpose tool="side" />}
        {...(list.length > 0 || hasPending
          ? {
              actions: (
                <>
                  <Button
                    variant="quiet"
                    size="sm"
                    icon={Pin}
                    pressed={pinned}
                    title={pinned ? "Saved when you close this tab" : "Cleared when you close this tab; press to keep"}
                    onClick={() => setPinned(!pinned)}
                  >
                    {pinned ? "Kept" : "Keep"}
                  </Button>
                  <Button variant="quiet" size="sm" icon={Eraser} onClick={clear}>
                    Clear
                  </Button>
                </>
              ),
            }
          : {})}
      >
        <div className="relative flex h-full min-h-0 flex-col">
          {empty && (
            // Over the whole body (the composer below paints over it), so the block sits where every other tab's empty state
            // does (its centre at 42 % of the body), not at 42 % of what the composer leaves.
            <div className="absolute inset-0 flex flex-col">
              <PanelEmpty
                title="Ask about this project"
                actions={STARTERS.map((q) => (
                  // Work-surface polish item 8: buttons that read as buttons, as the other tabs' empty-state actions.
                  <Button key={q} variant="secondary" size="sm" data-row onClick={() => void ask(q)}>
                    {q}
                  </Button>
                ))}
              >
                Without interrupting the work. Nothing here is added to the project's conversation.
              </PanelEmpty>
            </div>
          )}
          <ScrollArea ref={scroller} onScroll={onScroll} data-side-list className={showList ? "min-h-0 flex-1 px-pane pt-1" : "hidden"}>
            <div className="mx-auto flex w-full max-w-measure flex-col gap-4 px-2 pb-4">
              {load === "loading" && list.length === 0 && <SkeletonList count={2} size="md" />}
              {load === "error" && list.length === 0 && (
                <Notice
                  tone="error"
                  action={
                    <Button
                      variant="link"
                      size="xs"
                      onClick={() =>
                        void loadSide().then(
                          () => setLoad("ok"),
                          () => setLoad("error"),
                        )
                      }
                    >
                      Retry
                    </Button>
                  }
                >
                  Couldn't load earlier side questions.
                </Notice>
              )}
              {list.map((ex) => (
                <div key={ex.id} data-side-exchange className="flex min-w-0 flex-col gap-2">
                  {ex.question && <SideQuestion text={ex.question.text} />}
                  {ex.answer ? (
                    <Markdown text={ex.answer.text} className={proseClass("compact")} />
                  ) : pendingSideId === ex.id ? (
                    <Answering sideId={ex.id} />
                  ) : null}
                </div>
              ))}
              {noProvider && (
                <Notice
                  form="block"
                  tone="warn"
                  title="Nothing can answer a side question"
                  actions={
                    <Button variant="primary" size="sm" onClick={connectProvider}>
                      Connect a provider
                    </Button>
                  }
                >
                  Connect a provider, or choose a model for side questions below. Your question is still in the box.
                </Notice>
              )}
              {failed && (
                <Notice
                  form="block"
                  tone="error"
                  title="No answer"
                  actions={
                    asked && (
                      <Button size="sm" onClick={() => void ask(asked)}>
                        Ask again
                      </Button>
                    )
                  }
                >
                  {failed.message.replace(/\.$/, "")}.{failed.hint ? ` ${failed.hint}` : ""}
                </Notice>
              )}
            </div>
            <FloatRoom />
          </ScrollArea>
          {/* Centred reading measure matching Chat and Bots chat, while the header bar spans the full pane width. */}
          <div className={cn("relative mx-auto mt-auto shrink-0 px-pane pb-pane", PANEL_COLUMN)}>
            <form
              className="octo-composer flex w-full flex-col bg-raised"
              onSubmit={(e) => {
                e.preventDefault();
                void ask(text);
              }}
            >
              <label htmlFor={SIDE_INPUT_ID} className="sr-only">
                Side question
              </label>
              <div className="pt-3 pb-2">
                <TextField
                  id={SIDE_INPUT_ID}
                  ref={input}
                  variant="bare"
                  size="md"
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  placeholder={working ? "Answering…" : "Ask about this project…"}
                  autoComplete="off"
                  aria-describedby={sendError && sendError.code !== "no_provider" ? `${SIDE_INPUT_ID}-error` : undefined}
                  className="octo-composer-input px-2"
                />
              </div>
              <div className="flex items-center gap-1 px-2 pb-2">
                {sideModel !== null && (
                  <ModelPicker
                    label="Side question model"
                    value={sideModel}
                    onChoose={chooseModel}
                    side="top"
                    tip={
                      project?.models.side
                        ? undefined
                        : project?.models.orchestrator.startsWith("acp:")
                          ? "Side questions follow the active session until you choose a model"
                          : "Side questions use the Fast tier until you choose a model"
                    }
                  />
                )}
                <span className="ml-auto" />
                {working && bridge.stopSide ? (
                  <IconButton icon={Square} label="Stop" variant="primary" round onClick={stop} />
                ) : (
                  <IconButton icon={ArrowUp} label="Ask" shortcut="↵" variant="primary" round type="submit" disabled={!text.trim() || working} />
                )}
              </div>
            </form>
            {(sendError && sendError.code !== "no_provider") || modelError ? (
              <div id={`${SIDE_INPUT_ID}-error`} className="mt-1 px-2">
                <Notice tone="error">{modelError ?? `Couldn't ask: ${sendError?.message}. Your question is still in the box.`}</Notice>
              </div>
            ) : null}
          </div>
        </div>
      </Panel>
    </div>
  );
}

/** An answer in flight: the agent's reasoning (dim, as it streams), the text so far, and what it is doing now. */
function Answering({ sideId }: { sideId: string }) {
  const pending = useSidePending();
  const active = pending?.side_id === sideId;
  const text = useBatched(active ? pending.text : "");
  const thinking = useBatched(active ? (pending.thinking ?? "") : "");
  if (!active) return null;
  const label = pending.activity?.label ?? (text ? null : "Thinking…");
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {thinking && !text && <p className="line-clamp-4 text-xs wrap-anywhere whitespace-pre-wrap text-fg-3">{thinking}</p>}
      {text && <Markdown text={text} className={proseClass("compact")} streaming />}
      {label && (
        <p role="status" className="flex min-h-ctl-xs items-center gap-2 text-sm text-fg-3">
          <Spinner className="text-accent" />
          {label}
        </p>
      )}
    </div>
  );
}

/**
 * R2 (owner's addition 11 c): the question in the request bubble's form (styles.css, `[data-prompt] > [data-bubble]`):
 * right-aligned, as wide as its text, a pill on one line.
 */
function SideQuestion({ text }: { text: string }) {
  const box = useRef<HTMLParagraphElement>(null);
  const [oneLine, setOneLine] = useState(false);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const check = () => {
      if (el.clientHeight === 0) return;
      setOneLine(el.clientHeight <= parseFloat(getComputedStyle(el).lineHeight) * 1.5);
    };
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [text]);
  return (
    <div data-prompt className="relative">
      <div data-bubble data-one-line={oneLine || undefined} className="border border-transparent text-sm">
        <p ref={box} className="wrap-anywhere whitespace-pre-wrap">
          {text}
        </p>
      </div>
    </div>
  );
}
