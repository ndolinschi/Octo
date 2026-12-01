package bots

// Service methods: bot sessions, enrichment, the active-bot ledger and the host project watcher.

import (
	"context"
	"encoding/json"
	"fmt"
	"sync"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/bots/scheduler"
	"github.com/ndolinschi/Octo/apps/harness/internal/events"
	"github.com/ndolinschi/Octo/apps/harness/internal/project"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
)

// ensureBotSession guarantees that the host project and the bot's main session exist.
func (s *Service) ensureBotSession(ctx context.Context, bot Bot) (Bot, error) {
	if err := s.EnsureHostProject(ctx); err != nil {
		return Bot{}, err
	}
	if bot.SessionID != "" {
		if _, err := s.projects.GetSessionView(ctx, HostProjectID, bot.SessionID); err == nil {
			return bot, nil
		}
	}
	created, err := s.projects.CreateSessionWith(ctx, HostProjectID, project.CreateSessionInput{
		Title: bot.Name,
		Model: bot.Model,
		Mode:  projectstore.ModeAgent,
	})
	if err != nil {
		return Bot{}, fmt.Errorf("create missing bot session: %w", err)
	}
	sid := created.Session.ID
	updated, err := s.store.UpdateBot(ctx, bot.ID, UpdateBotInput{SessionID: &sid})
	if err != nil {
		return Bot{}, err
	}
	return updated, nil
}

func (s *Service) enrichBot(ctx context.Context, bot Bot) Bot {
	var hostDB *projectstore.DB
	if bot.SessionID != "" {
		if exists, _ := s.projectStore.Has(ctx, HostProjectID); exists {
			if db, err := s.projectStore.Get(ctx, HostProjectID); err == nil {
				hostDB = db
			}
		}
	}
	return s.enrichBotWithDB(ctx, bot, hostDB)
}

func (s *Service) enrichBotWithDB(ctx context.Context, bot Bot, hostDB *projectstore.DB) Bot {
	bot.HostProjectID = HostProjectID
	bot.State = StateIdle
	bot.SuggestedActions = DefaultSuggestedActions(bot.Role)

	if bot.SessionID != "" && hostDB != nil {
		if view, err := s.projects.GetSessionView(ctx, HostProjectID, bot.SessionID); err == nil {
			bot.State = mapSessionState(view.State)
			bot.PendingApprovals = view.PendingApprovals
			bot.PendingInputs = view.PendingInputs
			bot.NeedsYou = view.NeedsYou
			if view.LastActivityAt != "" {
				bot.LastActivityAt = view.LastActivityAt
			}
		}
		if msgs, err := hostDB.LastSessionMessages(ctx, bot.SessionID, 8); err == nil {
			if snippet := lastMessageSnippet(msgs); snippet != "" {
				bot.LastMessage = snippet
			}
		}
	}
	if bot.LastActivityAt == "" {
		bot.LastActivityAt = bot.UpdatedAt
	}
	return bot
}

func (s *Service) publishBotRefresh(ctx context.Context, botID string) {
	if bot, err := s.GetBot(ctx, botID); err == nil {
		s.events.PublishBotUpdated(bot)
	}
}

func (s *Service) markBotActive(botID string) {
	release := s.computer.MarkActive(botID)
	s.activeMu.Lock()
	s.activeReleases[botID] = append(s.activeReleases[botID], release)
	s.activeMu.Unlock()
}

func (s *Service) releaseBotActive(botID string) {
	s.activeMu.Lock()
	list := s.activeReleases[botID]
	var release func()
	if len(list) > 0 {
		last := len(list) - 1
		release = list[last]
		list[last] = nil
		list = list[:last]
		if len(list) == 0 {
			delete(s.activeReleases, botID)
		} else {
			s.activeReleases[botID] = list
		}
	}
	s.activeMu.Unlock()
	if release != nil {
		release()
	}
}

func (s *Service) releaseAllBotActive(botID string) {
	s.activeMu.Lock()
	list := s.activeReleases[botID]
	delete(s.activeReleases, botID)
	s.activeMu.Unlock()
	for _, release := range list {
		if release != nil {
			release()
		}
	}
}

func (s *Service) releaseAllActive() {
	s.activeMu.Lock()
	all := s.activeReleases
	s.activeReleases = make(map[string][]func())
	s.activeMu.Unlock()
	for _, list := range all {
		for _, release := range list {
			if release != nil {
				release()
			}
		}
	}
}

func (s *Service) ensureHostWatcher() {
	s.watchMu.Lock()
	if s.watchRunning || s.watchStopped {
		s.watchMu.Unlock()
		return
	}
	s.watchRunning = true
	watchCtx, cancel := context.WithCancel(context.Background())
	s.watchCancel = cancel
	s.watchWG.Add(2)
	s.watchMu.Unlock()

	var (
		dirtyMu       sync.Mutex
		dirtySessions = make(map[string]struct{})
		dirtySig      = make(chan struct{}, 1)
	)
	markDirty := func(sid string) {
		if sid == "" {
			return
		}
		dirtyMu.Lock()
		dirtySessions[sid] = struct{}{}
		dirtyMu.Unlock()
		select {
		case dirtySig <- struct{}{}:
		default:
		}
	}

	// Dedicated coalescing worker: keeps the event hub drain loop non-blocking so token
	// deltas never back up behind SQLite enrichment.
	go func() {
		defer s.watchWG.Done()
		for {
			select {
			case <-watchCtx.Done():
				return
			case <-dirtySig:
			}
			// Brief coalesce window to fold TurnFinished + immediate SessionUpdated into one refresh.
			timer := time.NewTimer(40 * time.Millisecond)
			select {
			case <-watchCtx.Done():
				timer.Stop()
				return
			case <-timer.C:
			}
			dirtyMu.Lock()
			batch := make([]string, 0, len(dirtySessions))
			for sid := range dirtySessions {
				batch = append(batch, sid)
				delete(dirtySessions, sid)
			}
			dirtyMu.Unlock()
			if len(batch) == 0 {
				continue
			}
			var hostDB *projectstore.DB
			if exists, _ := s.projectStore.Has(watchCtx, HostProjectID); exists {
				if db, err := s.projectStore.Get(watchCtx, HostProjectID); err == nil {
					hostDB = db
				}
			}
			for _, sid := range batch {
				if watchCtx.Err() != nil {
					return
				}
				bot, err := s.store.GetBotBySession(watchCtx, sid)
				if err != nil {
					continue
				}
				s.events.PublishBotUpdated(s.enrichBotWithDB(watchCtx, bot, hostDB))
			}
		}
	}()

	go func() {
		defer s.watchWG.Done()
		defer func() {
			s.watchMu.Lock()
			s.watchRunning = false
			s.watchCancel = nil
			s.watchMu.Unlock()
		}()
		backoff := 200 * time.Millisecond
		reconnected := false
		for {
			curCh, curUnsub, serr := s.projects.Subscribe(watchCtx, HostProjectID)
			if serr != nil {
				if watchCtx.Err() != nil {
					return
				}
				select {
				case <-watchCtx.Done():
					return
				case <-time.After(backoff):
				}
				if backoff < 2*time.Second {
					backoff *= 2
				}
				continue
			}
			if reconnected {
				s.reconcileActiveReleases(watchCtx)
			}
			backoff = 200 * time.Millisecond
			closed := false
			for !closed {
				select {
				case <-watchCtx.Done():
					curUnsub()
					return
				case ev, ok := <-curCh:
					if !ok {
						curUnsub()
						closed = true
						break
					}
					s.drainHostEvent(watchCtx, ev, markDirty)
				}
			}
			if watchCtx.Err() != nil {
				return
			}
			reconnected = true
			s.logger.Warn("bots host event subscriber dropped; re-subscribing")
			select {
			case <-watchCtx.Done():
				return
			case <-time.After(backoff):
			}
		}
	}()
}

// reconcileActiveReleases releases any computer active marks for bots whose sessions
// finished while the host watcher was reconnecting.
func (s *Service) reconcileActiveReleases(ctx context.Context) {
	s.activeMu.Lock()
	botIDs := make([]string, 0, len(s.activeReleases))
	for id := range s.activeReleases {
		botIDs = append(botIDs, id)
	}
	s.activeMu.Unlock()
	for _, id := range botIDs {
		bot, err := s.store.GetBot(ctx, id)
		if err != nil {
			s.releaseAllBotActive(id)
			continue
		}
		view, err := s.projects.GetSessionView(ctx, HostProjectID, bot.SessionID)
		if err != nil || (mapSessionState(view.State) != StateWorking && mapSessionState(view.State) != StateWaiting) {
			s.releaseAllBotActive(id)
		}
	}
}

func (s *Service) drainHostEvent(ctx context.Context, ev events.Event, markDirty func(string)) {
	switch ev.Type {
	case events.TurnFinished, events.SessionUpdated, events.ProjectAttention:
	default:
		return
	}
	var payload struct {
		SessionID string `json:"session_id"`
		Session   *struct {
			ID   string `json:"id"`
			Kind string `json:"kind"`
		} `json:"session"`
		Sessions []struct {
			SessionID string `json:"session_id"`
		} `json:"sessions"`
	}
	if err := json.Unmarshal(ev.Data, &payload); err != nil {
		return
	}
	if ev.Type == events.ProjectAttention {
		if len(payload.Sessions) > 0 {
			for _, item := range payload.Sessions {
				markDirty(item.SessionID)
			}
			return
		}
	}
	if ev.Type == events.SessionUpdated && payload.Session != nil && payload.Session.Kind != "" && payload.Session.Kind != string(projectstore.KindMain) {
		return
	}
	sid := payload.SessionID
	if sid == "" && payload.Session != nil {
		sid = payload.Session.ID
	}
	if sid == "" {
		return
	}
	if ev.Type == events.TurnFinished {
		if bot, err := s.store.GetBotBySession(ctx, sid); err == nil {
			s.releaseBotActive(bot.ID)
			s.raiseEvent(ctx, EventBotTurnFinished, bot.ID, map[string]string{"bot": bot.Slug, "bot_id": bot.ID})
		}
	}
	markDirty(sid)
}

func (s *Service) loadOrConvertRun(ctx context.Context, rec scheduler.RunRecord) BotRoutineRun {
	if runs, err := s.store.ListRoutineRuns(ctx, rec.RoutineID); err == nil {
		for _, r := range runs {
			if r.ID == rec.ID {
				return r
			}
		}
	}
	out := BotRoutineRun{
		ID:             rec.ID,
		RoutineID:      rec.RoutineID,
		BotID:          rec.BotID,
		TriggerSource:  fromSchedulerTriggerSource(rec.TriggerSource),
		Status:         fromSchedulerRunStatus(rec.Status),
		PayloadPreview: truncateText(rec.Payload, 500),
		Summary:        rec.Summary,
		Error:          rec.ErrorMessage,
		StartedAt:      Stamp(rec.StartedAt),
	}
	if rec.FinishedAt != nil {
		out.FinishedAt = Stamp(*rec.FinishedAt)
	}
	return out
}
