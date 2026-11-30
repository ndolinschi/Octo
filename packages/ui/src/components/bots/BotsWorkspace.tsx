import type { Bot, BotThread } from "@octo/agent-client";
import { Settings, Sparkles } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { errorMessage } from "../../lib/format";
import { useMediaQuery } from "../../lib/hooks";
import { usePhone } from "../../lib/phone";
import { useApp } from "../../state/app";
import { useBots } from "../../state/bots";
import { Button } from "../primitives/Button";
import { EmptyState } from "../primitives/EmptyState";
import { Notice } from "../primitives/Notice";
import { Presence } from "../primitives/Presence";
import { Sheet } from "../primitives/Sheet";
import { Spinner } from "../primitives/Status";
import { BotEditorSheet } from "../shared/BotEditorSheet";
import { BotComputerView } from "./BotComputerView";
import { BotInspector } from "./BotInspector";
import { BotsRail } from "./BotsRail";
import { BotThreadView } from "./BotThreadView";
import { MediaLightbox, type LightboxMedia } from "./MediaLightbox";

const EMPTY_ROUTINES: readonly never[] = [];
const EMPTY_HANDOFFS: readonly never[] = [];
const EMPTY_LIBRARY: readonly never[] = [];

/**
 * Hub-and-Spoke Bots Workspace (`#/bots/<botId>`): 3-pane adaptive layout with BotsRail,
 * persistent BotThreadView, toggleable BotInspector, shared BotComputerView split/sheet,
 * BotEditorSheet, and MediaLightbox.
 */
export function BotsWorkspace(props: { botId: string | null; onOpenSettings(): void; onOpenBot(id: string): void }) {
  const { botId, onOpenSettings, onOpenBot } = props;
  const { bridge } = useApp();
  const { available, loading, error: botsError, state, bootstrap, loadBotDetail, refresh } = useBots();

  const phone = usePhone();
  const wideRail = useMediaQuery("(min-width: 820px)");
  const wideInspector = useMediaQuery("(min-width: 1120px)");
  const showDockedRail = !phone && wideRail;
  const showDockedInspector = !phone && wideInspector;

  const [railDrawerOpen, setRailDrawerOpen] = useState(false);
  const [inspectorDesktopOpen, setInspectorDesktopOpen] = useState(true);
  const [inspectorDrawerOpen, setInspectorDrawerOpen] = useState(false);

  const [editorOpen, setEditorOpen] = useState(false);
  const [editingBot, setEditingBot] = useState<Bot | null>(null);
  const [lightboxMedia, setLightboxMedia] = useState<LightboxMedia | null>(null);
  const [computerOpen, setComputerOpen] = useState(false);

  const [bootstrapping, setBootstrapping] = useState(false);
  const [bootstrapError, setBootstrapError] = useState<string | null>(null);

  const [composerDraft, setComposerDraft] = useState("");
  const [draftNonce, setDraftNonce] = useState(0);

  const [threadState, setThreadState] = useState<{
    botId: string | null;
    thread: BotThread | null;
    loading: boolean;
    error: string | null;
  }>({ botId: null, thread: null, loading: false, error: null });
  const [refreshNonce, setRefreshNonce] = useState(0);
  const fetchSeq = useRef(0);

  const activeBot = useMemo<Bot | null>(() => {
    if (state.bots.length === 0) return null;
    if (botId) {
      const exact = state.bots.find((b) => b.id === botId);
      if (exact) return exact;
    }
    const visible = state.bots.filter((b) => !b.hidden);
    const pool = visible.length > 0 ? visible : state.bots;
    return pool.find((b) => b.role === "hub") ?? pool[0] ?? null;
  }, [botId, state.bots]);

  const activeBotId = activeBot?.id ?? null;
  const activeRoutines = activeBotId ? (state.routinesByBot[activeBotId] ?? EMPTY_ROUTINES) : EMPTY_ROUTINES;
  const activeHandoffs = activeBotId ? (state.handoffsByBot[activeBotId] ?? EMPTY_HANDOFFS) : EMPTY_HANDOFFS;
  const activeLibrary = activeBotId ? (state.libraryByBot[activeBotId] ?? EMPTY_LIBRARY) : EMPTY_LIBRARY;

  // Refresh detail & thread whenever active bot changes or SSE updates its state/activity/counts.
  const activeSyncSignature = activeBot
    ? `${activeBot.id}|${activeBot.updated_at}|${activeBot.state}|${activeBot.last_activity_at ?? ""}|${activeBot.pending_approvals}|${activeBot.pending_inputs}|${activeHandoffs.length}|${activeLibrary.length}`
    : "";

  useEffect(() => {
    if (!activeBotId) return;
    const seq = ++fetchSeq.current;
    let alive = true;

    void loadBotDetail(activeBotId).catch(() => undefined);

    const api = bridge.bots;
    if (!api) {
      return () => {
        alive = false;
      };
    }

    void api
      .getThread(activeBotId)
      .then((nextThread) => {
        if (!alive || fetchSeq.current !== seq) return;
        setThreadState({ botId: activeBotId, thread: nextThread, loading: false, error: null });
      })
      .catch((e: unknown) => {
        if (!alive || fetchSeq.current !== seq) return;
        setThreadState((prev) => ({
          botId: activeBotId,
          thread: prev.botId === activeBotId ? prev.thread : null,
          loading: false,
          error: errorMessage(e),
        }));
      });

    return () => {
      alive = false;
    };
  }, [activeBotId, activeSyncSignature, bridge.bots, loadBotDetail, refreshNonce]);

  const handleSelectBot = useCallback(
    (nextId: string) => {
      setRailDrawerOpen(false);
      setComposerDraft("");
      onOpenBot(nextId);
    },
    [onOpenBot],
  );

  const handleNewBot = useCallback(() => {
    setRailDrawerOpen(false);
    setEditingBot(null);
    setEditorOpen(true);
  }, []);

  const handleRunPrompt = useCallback(
    (prompt: string) => {
      setComposerDraft(prompt);
      setDraftNonce((n) => n + 1);
      if (!showDockedInspector) setInspectorDrawerOpen(false);
    },
    [showDockedInspector],
  );

  const handleToggleInspector = useCallback(() => {
    if (showDockedInspector) {
      setInspectorDesktopOpen((v) => !v);
    } else {
      setInspectorDrawerOpen((v) => !v);
    }
  }, [showDockedInspector]);

  const handleOpenComputer = useCallback(() => {
    if (!showDockedInspector) setInspectorDrawerOpen(false);
    setComputerOpen(true);
  }, [showDockedInspector]);

  const handleBootstrap = useCallback(async () => {
    setBootstrapping(true);
    setBootstrapError(null);
    try {
      await bootstrap();
    } catch (e) {
      setBootstrapError(errorMessage(e));
    } finally {
      setBootstrapping(false);
    }
  }, [bootstrap]);

  const effectiveInspectorOpen = showDockedInspector ? inspectorDesktopOpen : inspectorDrawerOpen;

  if (!available) {
    return (
      <div data-bots-workspace="" className="flex h-full min-h-0 flex-1 flex-col bg-window p-gutter phone:p-0">
        <div
          data-panel="bots-empty"
          className="flex min-h-0 flex-1 flex-col rounded-xl border border-panel-edge bg-panel shadow-panel phone:rounded-none phone:border-0 phone:shadow-none"
        >
          <EmptyState
            title="Bots are unavailable"
            actions={
              <Button variant="secondary" size="sm" icon={Settings} onClick={onOpenSettings}>
                Open Bot Settings
              </Button>
            }
          >
            This bridge does not expose the Bots API.
          </EmptyState>
        </div>
      </div>
    );
  }

  if (loading && state.bots.length === 0) {
    return (
      <div data-bots-workspace="" className="flex h-full min-h-0 flex-1 flex-col bg-window p-gutter phone:p-0">
        <div
          data-panel="bots-loading"
          className="flex min-h-0 flex-1 items-center justify-center gap-2 rounded-xl border border-panel-edge bg-panel text-sm text-fg-3 shadow-panel phone:rounded-none phone:border-0 phone:shadow-none"
        >
          <Spinner size="sm" />
          <span>Loading bots…</span>
        </div>
      </div>
    );
  }

  if (!activeBot) {
    return (
      <div data-bots-workspace="" className="flex h-full min-h-0 flex-1 flex-col bg-window p-gutter phone:p-0">
        <div
          data-panel="bots-empty"
          className="flex min-h-0 flex-1 flex-col rounded-xl border border-panel-edge bg-panel shadow-panel phone:rounded-none phone:border-0 phone:shadow-none"
        >
          {(botsError || bootstrapError) && (
            <div className="shrink-0 px-4 pt-4">
              <Notice
                tone="error"
                action={
                  botsError ? (
                    <Button variant="link" size="xs" onClick={() => void refresh()}>
                      Retry
                    </Button>
                  ) : undefined
                }
              >
                {bootstrapError ?? botsError}
              </Notice>
            </div>
          )}
          <EmptyState
            title="Set up Octo Bots"
            actions={
              <div className="flex flex-wrap items-center justify-center gap-2">
                <Button variant="primary" size="md" icon={Sparkles} loading={bootstrapping} onClick={() => void handleBootstrap()}>
                  Initialize Octo Hub
                </Button>
                <Button variant="quiet" size="md" icon={Settings} onClick={onOpenSettings}>
                  Open Bot Settings
                </Button>
              </div>
            }
          >
            Create your always-on Octo Hub to coordinate routines, delegated spoke tasks, and workspace briefs.
          </EmptyState>
        </div>
      </div>
    );
  }

  const currentThread = threadState.botId === activeBot.id ? threadState.thread : null;
  const threadLoading = threadState.botId === activeBot.id ? threadState.loading : true;
  const threadError = threadState.botId === activeBot.id ? threadState.error : null;

  return (
    <div data-bots-workspace="" className="flex h-full min-h-0 flex-1 gap-gutter bg-window p-gutter phone:p-0">
      {/* Left Rail (desktop docked) */}
      {showDockedRail && (
        <BotsRail bots={state.bots} activeBotId={activeBot.id} onSelectBot={handleSelectBot} onNewBot={handleNewBot} className="w-64 shrink-0" />
      )}

      {/* Center Persistent Thread */}
      <BotThreadView
        bot={activeBot}
        allBots={state.bots}
        thread={currentThread}
        handoffs={activeHandoffs}
        library={activeLibrary}
        computer={state.computer}
        loading={threadLoading}
        error={threadError}
        inspectorOpen={effectiveInspectorOpen}
        showRailToggle={!showDockedRail}
        draft={composerDraft}
        draftNonce={draftNonce}
        onDraftChange={setComposerDraft}
        onRefresh={() => setRefreshNonce((n) => n + 1)}
        onToggleRail={() => setRailDrawerOpen(true)}
        onToggleInspector={handleToggleInspector}
        onOpenBot={handleSelectBot}
        onOpenSettings={onOpenSettings}
        onOpenComputer={handleOpenComputer}
        onOpenMedia={setLightboxMedia}
      />

      {/* Right Inspector (desktop docked) */}
      {showDockedInspector && inspectorDesktopOpen && (
        <div
          data-panel="bot-inspector"
          className="flex min-h-0 w-80 shrink-0 flex-col overflow-clip rounded-xl border border-panel-edge bg-panel shadow-panel contain-inline-size"
        >
          <BotInspector
            bot={activeBot}
            routines={[...activeRoutines]}
            handoffs={[...activeHandoffs]}
            library={[...activeLibrary]}
            computer={state.computer}
            onClose={() => setInspectorDesktopOpen(false)}
            onRunPrompt={handleRunPrompt}
            onOpenBot={handleSelectBot}
            onOpenSettings={onOpenSettings}
            onOpenMedia={setLightboxMedia}
            onOpenComputer={() => setComputerOpen(true)}
          />
        </div>
      )}

      {/* Narrow/Phone Left Rail Sheet */}
      <Presence show={!showDockedRail && railDrawerOpen}>
        <Sheet variant="full" label="Bots" onClose={() => setRailDrawerOpen(false)}>
          <BotsRail bots={state.bots} activeBotId={activeBot.id} onSelectBot={handleSelectBot} onNewBot={handleNewBot} embedded className="h-full" />
        </Sheet>
      </Presence>

      {/* Narrow/Phone Inspector Sheet */}
      <Presence show={!showDockedInspector && inspectorDrawerOpen}>
        <Sheet
          variant={phone ? "full" : "bottom"}
          bare
          label={`${activeBot.name} inspector`}
          onClose={() => setInspectorDrawerOpen(false)}
          {...(!phone ? { className: "h-[82dvh]" } : {})}
        >
          <BotInspector
            bot={activeBot}
            routines={[...activeRoutines]}
            handoffs={[...activeHandoffs]}
            library={[...activeLibrary]}
            computer={state.computer}
            onClose={() => setInspectorDrawerOpen(false)}
            onRunPrompt={handleRunPrompt}
            onOpenBot={handleSelectBot}
            onOpenSettings={onOpenSettings}
            onOpenMedia={setLightboxMedia}
            onOpenComputer={() => {
              setInspectorDrawerOpen(false);
              setComputerOpen(true);
            }}
          />
        </Sheet>
      </Presence>

      {/* Shared Computer Dialog */}
      <Presence show={computerOpen}>
        <BotComputerView bot={activeBot} computer={state.computer} onClose={() => setComputerOpen(false)} />
      </Presence>

      {/* Create / Edit Bot Sheet */}
      <BotEditorSheet
        open={editorOpen}
        bot={editingBot}
        onClose={() => setEditorOpen(false)}
        onSaved={(saved) => {
          setEditorOpen(false);
          onOpenBot(saved.id);
        }}
      />

      {/* Full-screen Media Lightbox */}
      <MediaLightbox media={lightboxMedia} onClose={() => setLightboxMedia(null)} />
    </div>
  );
}
