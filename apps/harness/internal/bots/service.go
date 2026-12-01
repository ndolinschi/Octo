package bots

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/approval"
	"github.com/ndolinschi/Octo/apps/harness/internal/bots/computer"
	"github.com/ndolinschi/Octo/apps/harness/internal/bots/scheduler"
	"github.com/ndolinschi/Octo/apps/harness/internal/events"
	"github.com/ndolinschi/Octo/apps/harness/internal/inputs"
	"github.com/ndolinschi/Octo/apps/harness/internal/project"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
)

var (
	// ErrBotRunning is returned when an operation (such as DeleteBot) is refused
	// because the bot currently has a working or waiting turn.
	ErrBotRunning = fmt.Errorf("%w: bot is currently running", ErrConflict)

	// ErrDelegationDisabled is returned when Hub-and-Spoke delegation is turned off in settings.
	ErrDelegationDisabled = fmt.Errorf("%w: delegation is disabled", ErrConflict)

	// ErrBotDisabled is returned when sending work to a disabled bot.
	ErrBotDisabled = fmt.Errorf("%w: bot is disabled", ErrConflict)

	// Re-exported scheduler errors for HTTP handlers and callers.
	ErrUnauthorizedWebhook = scheduler.ErrUnauthorizedWebhook
	ErrRateLimited         = scheduler.ErrRateLimited
	ErrRoutineDisabled     = scheduler.ErrRoutineDisabled
)

// BotsOverview is the payload for GET /v1/bots and POST /v1/bots/bootstrap.
type BotsOverview struct {
	Bots          []Bot          `json:"bots"`
	Settings      BotsSettings   `json:"settings"`
	Computer      ComputerStatus `json:"computer"`
	Templates     []BotTemplate  `json:"templates"`
	HostProjectID string         `json:"host_project_id"`
}

// BotDetail is the payload for GET /v1/bots/{id}.
type BotDetail struct {
	Bot           Bot              `json:"bot"`
	Routines      []BotRoutine     `json:"routines"`
	Handoffs      []BotHandoff     `json:"handoffs"`
	LibraryRecent []BotLibraryItem `json:"library_recent"`
}

// BotThread is the payload for GET /v1/bots/{id}/thread.
type BotThread struct {
	Bot           Bot                    `json:"bot"`
	HostProjectID string                 `json:"host_project_id"`
	SessionID     string                 `json:"session_id"`
	Messages      []projectstore.Message `json:"messages"`
	Compactions   []project.Compaction   `json:"compactions"`
	Handoffs      []BotHandoff           `json:"handoffs"`
	RoutineRuns   []BotRoutineRun        `json:"routine_runs"`
	Approvals     []approval.Approval    `json:"approvals"`
	Inputs        []inputs.Input         `json:"inputs"`
}

// SendBotMessageResult is the payload for POST /v1/bots/{id}/messages.
type SendBotMessageResult struct {
	Message    *projectstore.Message       `json:"message,omitempty"`
	Queued     *projectstore.QueuedMessage `json:"queued,omitempty"`
	WaitingFor string                      `json:"waiting_for,omitempty"`
}

// RoutineWithSecret wraps a BotRoutine with a one-time plaintext webhook secret.
type RoutineWithSecret struct {
	Routine       BotRoutine `json:"routine"`
	WebhookSecret string     `json:"webhook_secret,omitempty"`
}

// ServiceConfig configures NewService.
type ServiceConfig struct {
	Store        *Store
	Computer     computer.Backend
	Projects     *project.Service
	ProjectStore *projectstore.Store
	Events       *EventHub
	Logger       *slog.Logger
	TickInterval time.Duration
	Now          func() time.Time
}

// Service is the Bots domain service coordinating persistence, the hidden __bots__
// host project, the shared computer backend, the routine scheduler, Hub-and-Spoke
// handoffs, and the Bots SSE EventHub.
type Service struct {
	store        *Store
	computer     computer.Backend
	projects     *project.Service
	projectStore *projectstore.Store
	events       *EventHub
	scheduler    *scheduler.Scheduler
	logger       *slog.Logger
	now          func() time.Time

	hostReady   atomic.Bool
	hostMu      sync.Mutex
	bootstrapMu sync.Mutex

	activeMu       sync.Mutex
	activeReleases map[string][]func()

	peerMu    sync.Mutex
	peerSends map[string][]time.Time

	watchMu      sync.Mutex
	watchRunning bool
	watchStopped bool
	watchCancel  context.CancelFunc
	watchWG      sync.WaitGroup
}

// NewService constructs a Bots domain service and wires its computer status callback
// and routine scheduler.
func NewService(cfg ServiceConfig) (*Service, error) {
	if cfg.Store == nil {
		return nil, fmt.Errorf("bots: store is required")
	}
	if cfg.Computer == nil {
		return nil, fmt.Errorf("bots: computer backend is required")
	}
	if cfg.Projects == nil {
		return nil, fmt.Errorf("bots: project service is required")
	}
	if cfg.ProjectStore == nil {
		return nil, fmt.Errorf("bots: project store is required")
	}
	hub := cfg.Events
	if hub == nil {
		hub = NewEventHub()
	}
	logger := cfg.Logger
	if logger == nil {
		logger = slog.Default()
	}
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = time.Now
	}

	s := &Service{
		store:          cfg.Store,
		computer:       cfg.Computer,
		projects:       cfg.Projects,
		projectStore:   cfg.ProjectStore,
		events:         hub,
		logger:         logger,
		now:            nowFn,
		activeReleases: make(map[string][]func()),
	}

	s.computer.SetOnStatus(func(st computer.Status) {
		s.events.PublishComputerStatus(toComputerStatus(st))
	})

	s.scheduler = scheduler.New(
		&schedulerStoreAdapter{svc: s},
		&schedulerExecutor{svc: s},
		scheduler.Config{
			TickInterval: cfg.TickInterval,
			Now:          nowFn,
			Logger:       logger,
		},
	)
	return s, nil
}

// Start recovers interrupted runs, starts the routine scheduler loop, and begins
// watching __bots__ session events if the host project already exists.
func (s *Service) Start(ctx context.Context) error {
	if err := s.scheduler.Start(ctx); err != nil {
		return err
	}
	if exists, err := s.projectStore.Has(ctx, HostProjectID); err == nil && exists {
		s.hostReady.Store(true)
		if err := s.syncHostConcurrency(ctx); err != nil {
			s.logger.Warn("apply bots max_concurrent failed", "err", err)
		}
		s.ensureHostWatcher()
	}
	return nil
}

// Stop stops the routine scheduler, host event watcher, active computer marks, and event hub.
func (s *Service) Stop() {
	s.scheduler.Stop()

	s.watchMu.Lock()
	s.watchStopped = true
	cancel := s.watchCancel
	s.watchCancel = nil
	s.watchMu.Unlock()
	if cancel != nil {
		cancel()
	}
	s.watchWG.Wait()

	s.releaseAllActive()
	s.events.Close()
}

// Close implements io.Closer by calling Stop.
func (s *Service) Close() error {
	s.Stop()
	return nil
}

func (s *Service) Events() *EventHub                    { return s.events }
func (s *Service) Scheduler() *scheduler.Scheduler      { return s.scheduler }
func (s *Service) Store() *Store                        { return s.store }
func (s *Service) Computer() computer.Backend           { return s.computer }
func (s *Service) HostProjectID() string                { return HostProjectID }
func (s *Service) Subscribe() (<-chan BotEvent, func()) { return s.events.Subscribe() }

// EnsureHostProject lazily and idempotently creates the hidden __bots__ host project
// in registry.sqlite pointing at the computer backend's workspace root.
func (s *Service) EnsureHostProject(ctx context.Context) error {
	if s.hostReady.Load() {
		s.ensureHostWatcher()
		return nil
	}
	s.hostMu.Lock()
	defer s.hostMu.Unlock()
	if s.hostReady.Load() {
		s.ensureHostWatcher()
		return nil
	}

	exists, err := s.projectStore.Has(ctx, HostProjectID)
	if err != nil {
		return fmt.Errorf("check host project: %w", err)
	}
	if exists {
		s.hostReady.Store(true)
		s.ensureHostWatcher()
		return nil
	}

	root := s.computer.WorkspaceRoot()
	if err := os.MkdirAll(root, 0o700); err != nil {
		return fmt.Errorf("create bots workspace root: %w", err)
	}

	defaults := s.projects.Defaults()
	modelsJSON, err := json.Marshal(defaults.Models)
	if err != nil {
		return fmt.Errorf("marshal default models: %w", err)
	}
	maxDepth := defaults.MaxDepth
	if maxDepth <= 0 {
		maxDepth = 2
	}

	db, err := s.projectStore.CreateWithID(ctx, HostProjectID, projectstore.NewProject{
		Name:              "Bots",
		Description:       "Internal host project for Always-On Bots",
		ModelsJSON:        string(modelsJSON),
		MaxDepth:          maxDepth,
		Access:            projectstore.AccessSupervised,
		Network:           projectstore.NetworkOff,
		Mode:              projectstore.ModeAgent,
		OrchestratorModel: defaults.Models.Orchestrator,
		Folders: []projectstore.Folder{{
			ID:    projectstore.NewID("fld"),
			Label: "workspace",
			Path:  root,
		}},
	})
	if err != nil && !errors.Is(err, projectstore.ErrExists) {
		return fmt.Errorf("create host project: %w", err)
	}
	if db == nil {
		db, err = s.projectStore.Get(ctx, HostProjectID)
		if err != nil {
			return fmt.Errorf("open host project: %w", err)
		}
	}

	ss := projectstore.DefaultSessionsSettings()
	ss.MaxRunning = s.maxRunning(ctx)
	if err := db.SetSessionsSettings(ctx, ss); err != nil {
		return fmt.Errorf("configure host project session settings: %w", err)
	}

	s.hostReady.Store(true)
	s.ensureHostWatcher()
	return nil
}

// maxRunning is the Bots "Max concurrent bots" setting as the host project's
// running-sessions cap (F6): bots past it wait in their session queue for a slot.
func (s *Service) maxRunning(ctx context.Context) int {
	n := DefaultSettings().MaxConcurrent
	if st, err := s.store.GetSettings(ctx); err == nil && st.MaxConcurrent > 0 {
		n = st.MaxConcurrent
	}
	return min(max(n, 1), projectstore.MaxRunningLimit)
}

// syncHostConcurrency applies MaxConcurrent to an existing host project.
func (s *Service) syncHostConcurrency(ctx context.Context) error {
	exists, err := s.projectStore.Has(ctx, HostProjectID)
	if err != nil || !exists {
		return err
	}
	db, err := s.projectStore.Get(ctx, HostProjectID)
	if err != nil {
		return err
	}
	ss := db.SessionsSettings(ctx)
	want := s.maxRunning(ctx)
	if ss.MaxRunning == want {
		return nil
	}
	ss.MaxRunning = want
	return db.SetSessionsSettings(ctx, ss)
}

// Overview returns all enriched bots, global settings, computer status, starter templates,
// and the host project ID.
func (s *Service) Overview(ctx context.Context) (BotsOverview, error) {
	bots, err := s.store.ListBots(ctx)
	if err != nil {
		return BotsOverview{}, err
	}
	var hostDB *projectstore.DB
	if len(bots) > 0 {
		if exists, _ := s.projectStore.Has(ctx, HostProjectID); exists {
			if db, err := s.projectStore.Get(ctx, HostProjectID); err == nil {
				hostDB = db
			}
		}
	}
	enriched := make([]Bot, len(bots))
	for i, b := range bots {
		enriched[i] = s.enrichBotWithDB(ctx, b, hostDB)
	}
	settings, err := s.store.GetSettings(ctx)
	if err != nil {
		return BotsOverview{}, err
	}
	comp, err := s.GetComputerStatus(ctx)
	if err != nil {
		return BotsOverview{}, err
	}
	return BotsOverview{
		Bots:          enriched,
		Settings:      settings,
		Computer:      comp,
		Templates:     DefaultTemplates(),
		HostProjectID: HostProjectID,
	}, nil
}

// Bootstrap idempotently ensures the hidden host project exists and creates the
// default "Chief of Staff" coordinator bot from the octo-hub template if no bots exist yet.
func (s *Service) Bootstrap(ctx context.Context) (BotsOverview, error) {
	s.bootstrapMu.Lock()
	if err := s.EnsureHostProject(ctx); err != nil {
		s.bootstrapMu.Unlock()
		return BotsOverview{}, err
	}
	existing, err := s.store.ListBots(ctx)
	if err != nil {
		s.bootstrapMu.Unlock()
		return BotsOverview{}, err
	}
	if len(existing) == 0 {
		pinned := true
		if _, err := s.CreateBot(ctx, CreateBotInput{
			TemplateID: "octo-hub",
			Name:       "Chief of Staff",
			Role:       RoleHub,
			Pinned:     &pinned,
		}); err != nil {
			s.bootstrapMu.Unlock()
			return BotsOverview{}, err
		}
	}
	s.bootstrapMu.Unlock()
	return s.Overview(ctx)
}

// CreateBot creates a new Bot with a dedicated main session inside __bots__,
// prepares its workspace directory, optionally creates a starter routine from its
// template, and publishes bot.updated.
func (s *Service) CreateBot(ctx context.Context, in CreateBotInput) (Bot, error) {
	var starter *StarterRoutine
	if tid := strings.TrimSpace(in.TemplateID); tid != "" {
		tpl, ok := TemplateByID(tid)
		if !ok {
			return Bot{}, fmt.Errorf("%w: unknown template_id %q", ErrInvalid, tid)
		}
		if strings.TrimSpace(in.Name) == "" {
			in.Name = tpl.Name
		}
		if in.Role == "" {
			in.Role = tpl.Role
		}
		if strings.TrimSpace(in.Charter) == "" {
			in.Charter = tpl.Charter
		}
		if in.AvatarIcon == "" {
			in.AvatarIcon = tpl.AvatarIcon
		}
		if in.AvatarColor == "" {
			in.AvatarColor = tpl.AvatarColor
		}
		if in.AccessMode == "" {
			in.AccessMode = tpl.AccessMode
		}
		if in.UnattendedPolicy == "" {
			in.UnattendedPolicy = tpl.UnattendedPolicy
		}
		starter = tpl.StarterRoutine
	}

	if strings.TrimSpace(in.Name) == "" {
		return Bot{}, fmt.Errorf("%w: bot name is required", ErrInvalid)
	}

	settings, err := s.store.GetSettings(ctx)
	if err != nil {
		return Bot{}, err
	}
	if in.UnattendedPolicy == "" {
		in.UnattendedPolicy = settings.DefaultUnattendedPolicy
	}

	if err := s.EnsureHostProject(ctx); err != nil {
		return Bot{}, err
	}

	createdSess, err := s.projects.CreateSessionWith(ctx, HostProjectID, project.CreateSessionInput{
		Title: strings.TrimSpace(in.Name),
		Model: strings.TrimSpace(in.Model),
		Mode:  projectstore.ModeAgent,
	})
	if err != nil {
		return Bot{}, fmt.Errorf("create bot session: %w", err)
	}
	in.SessionID = createdSess.Session.ID

	var prevHubID string
	if in.Role == RoleHub && settings.HubBotID != "" {
		prevHubID = settings.HubBotID
	}

	bot, err := s.store.CreateBot(ctx, in)
	if err != nil {
		_ = s.projects.DeleteSession(ctx, HostProjectID, createdSess.Session.ID)
		return Bot{}, err
	}

	if err := s.computer.EnsureReady(ctx, bot.Slug); err != nil {
		_ = s.store.DeleteBot(ctx, bot.ID)
		_ = s.projects.DeleteSession(ctx, HostProjectID, createdSess.Session.ID)
		return Bot{}, fmt.Errorf("prepare bot workspace: %w", err)
	}

	if starter != nil {
		disabled := false
		if _, rerr := s.CreateRoutine(ctx, bot.ID, CreateRoutineInput{
			Name:            starter.Name,
			Instruction:     starter.Instruction,
			TriggerKind:     TriggerCron,
			CronExpr:        starter.CronExpr,
			Timezone:        settings.Timezone,
			ScheduleSummary: starter.ScheduleSummary,
			NotifyOn:        NotifyChangesOnly,
			Enabled:         &disabled,
		}); rerr != nil {
			s.logger.Warn("create starter routine failed", "bot_id", bot.ID, "err", rerr)
		} else if refreshed, gerr := s.store.GetBot(ctx, bot.ID); gerr == nil {
			bot = refreshed
		}
	}

	enriched := s.enrichBot(ctx, bot)
	s.events.PublishBotUpdated(enriched)
	if prevHubID != "" && prevHubID != enriched.ID {
		s.publishBotRefresh(ctx, prevHubID)
	}
	if enriched.Role == RoleHub {
		if updatedSettings, serr := s.store.GetSettings(ctx); serr == nil {
			s.events.PublishSettingsUpdated(updatedSettings)
		}
	}
	return enriched, nil
}

// GetBot returns a single enriched Bot.
func (s *Service) GetBot(ctx context.Context, id string) (Bot, error) {
	bot, err := s.store.GetBot(ctx, id)
	if err != nil {
		return Bot{}, err
	}
	return s.enrichBot(ctx, bot), nil
}

// GetBotDetail returns a bot together with its routines, handoffs, and recent Library items.
func (s *Service) GetBotDetail(ctx context.Context, id string) (BotDetail, error) {
	bot, err := s.GetBot(ctx, id)
	if err != nil {
		return BotDetail{}, err
	}
	routines, err := s.store.ListRoutines(ctx, id)
	if err != nil {
		return BotDetail{}, err
	}
	handoffs, err := s.store.ListHandoffsForBot(ctx, id, 50)
	if err != nil {
		return BotDetail{}, err
	}
	library, err := s.store.ListLibraryItems(ctx, id, LibraryFilter{Limit: 12})
	if err != nil {
		return BotDetail{}, err
	}
	return BotDetail{
		Bot:           bot,
		Routines:      routines,
		Handoffs:      handoffs,
		LibraryRecent: library,
	}, nil
}

// UpdateBot updates a bot's persisted configuration and syncs its host session title/model.
func (s *Service) UpdateBot(ctx context.Context, id string, in UpdateBotInput) (Bot, error) {
	var prevHubID string
	if in.Role != nil && *in.Role == RoleHub {
		if existing, lerr := s.store.ListBots(ctx); lerr == nil {
			for _, b := range existing {
				if b.Role == RoleHub && b.ID != id {
					prevHubID = b.ID
					break
				}
			}
		}
	}
	bot, err := s.store.UpdateBot(ctx, id, in)
	if err != nil {
		return Bot{}, err
	}

	if bot.SessionID != "" && (in.Name != nil || in.Model != nil) {
		if exists, _ := s.projectStore.Has(ctx, HostProjectID); exists {
			patch := project.SessionPatch{}
			if in.Name != nil {
				name := bot.Name
				patch.Title = &name
			}
			if in.Model != nil {
				model := bot.Model
				patch.Model = &model
			}
			if _, perr := s.projects.PatchSessionWith(ctx, HostProjectID, bot.SessionID, patch); perr != nil {
				s.logger.Warn("sync bot session metadata failed", "bot_id", bot.ID, "session_id", bot.SessionID, "err", perr)
				if patch.Title != nil && patch.Model != nil {
					if _, terr := s.projects.PatchSession(ctx, HostProjectID, bot.SessionID, patch.Title, nil); terr != nil {
						s.logger.Warn("sync bot session title fallback failed", "bot_id", bot.ID, "session_id", bot.SessionID, "err", terr)
					}
				}
			}
		}
	}

	enriched := s.enrichBot(ctx, bot)
	s.events.PublishBotUpdated(enriched)
	if prevHubID != "" {
		s.publishBotRefresh(ctx, prevHubID)
	}
	if in.Role != nil {
		if updatedSettings, serr := s.store.GetSettings(ctx); serr == nil {
			s.events.PublishSettingsUpdated(updatedSettings)
		}
	}
	return enriched, nil
}

// DeleteBot refuses deletion with ErrBotRunning if the bot's session is currently
// working or waiting; otherwise removes the bot, cleans up its host session, and
// publishes bot.deleted.
func (s *Service) DeleteBot(ctx context.Context, id string) error {
	raw, err := s.store.GetBot(ctx, id)
	if err != nil {
		return err
	}
	enriched := s.enrichBot(ctx, raw)
	if enriched.State == StateWorking || enriched.State == StateWaiting {
		return ErrBotRunning
	}

	wasHub := raw.Role == RoleHub
	if raw.SessionID != "" {
		if exists, _ := s.projectStore.Has(ctx, HostProjectID); exists {
			if detail, serr := s.projects.GetSession(ctx, HostProjectID, raw.SessionID); serr == nil {
				if detail.Session.State == projectstore.SessionWorking || detail.Session.State == projectstore.SessionWaiting {
					return ErrBotRunning
				}
			}
			if derr := s.projects.DeleteSession(ctx, HostProjectID, raw.SessionID); derr != nil {
				// If the session happened to be the host project's default session, archive it cleanly.
				archived := true
				_, _ = s.projects.PatchSession(ctx, HostProjectID, raw.SessionID, nil, &archived)
			}
		}
	}

	if err := s.store.DeleteBot(ctx, id); err != nil {
		return err
	}
	s.releaseAllBotActive(id)
	s.events.PublishBotDeleted(id)

	if wasHub {
		if updatedSettings, serr := s.store.GetSettings(ctx); serr == nil {
			s.events.PublishSettingsUpdated(updatedSettings)
		}
	}
	return nil
}

// GetBotThread loads the bot's conversation transcript, compactions, handoffs,
// routine runs, pending approvals, and pending input forms.
func (s *Service) GetBotThread(ctx context.Context, id string) (BotThread, error) {
	bot, err := s.GetBot(ctx, id)
	if err != nil {
		return BotThread{}, err
	}

	out := BotThread{
		Bot:           bot,
		HostProjectID: HostProjectID,
		SessionID:     bot.SessionID,
		Messages:      []projectstore.Message{},
		Compactions:   []project.Compaction{},
		Handoffs:      []BotHandoff{},
		RoutineRuns:   []BotRoutineRun{},
		Approvals:     []approval.Approval{},
		Inputs:        []inputs.Input{},
	}

	if bot.SessionID != "" {
		if exists, _ := s.projectStore.Has(ctx, HostProjectID); exists {
			if sm, err := s.projects.SessionMessagesOf(ctx, HostProjectID, bot.SessionID); err == nil {
				if sm.Messages != nil {
					out.Messages = sm.Messages
				}
				if sm.Compactions != nil {
					out.Compactions = sm.Compactions
				}
			}
			if approvals, err := s.projects.SessionApprovals(ctx, HostProjectID, bot.SessionID); err == nil && approvals != nil {
				out.Approvals = approvals
			}
			if formInputs, err := s.projects.SessionInputs(ctx, HostProjectID, bot.SessionID); err == nil && formInputs != nil {
				out.Inputs = formInputs
			}
		}
	}

	if handoffs, err := s.store.ListHandoffsForBot(ctx, bot.ID, 50); err == nil && handoffs != nil {
		out.Handoffs = handoffs
	}
	if runs, err := s.store.ListBotRoutineRuns(ctx, bot.ID, 50); err == nil && runs != nil {
		out.RoutineRuns = runs
	}
	return out, nil
}

// SendMessage submits a user (or delegated) message to the bot's dedicated session in __bots__.
func (s *Service) SendMessage(ctx context.Context, botID, text, mode string, attachments []string) (SendBotMessageResult, error) {
	bot, err := s.store.GetBot(ctx, botID)
	if err != nil {
		return SendBotMessageResult{}, err
	}
	if !bot.Enabled {
		return SendBotMessageResult{}, ErrBotDisabled
	}
	if settings, serr := s.store.GetSettings(ctx); serr != nil {
		return SendBotMessageResult{}, serr
	} else if !settings.Enabled {
		return SendBotMessageResult{}, ErrBotsDisabled
	}
	if strings.TrimSpace(text) == "" && len(attachments) == 0 {
		return SendBotMessageResult{}, fmt.Errorf("%w: message text is required", ErrInvalid)
	}

	bot, err = s.ensureBotSession(ctx, bot)
	if err != nil {
		return SendBotMessageResult{}, err
	}
	if err := s.computer.EnsureReady(ctx, bot.Slug); err != nil {
		return SendBotMessageResult{}, fmt.Errorf("prepare bot workspace: %w", err)
	}

	var modePtr *string
	if m := strings.TrimSpace(mode); m != "" {
		modePtr = &m
	}

	s.markBotActive(bot.ID)
	msg, queued, err := s.projects.PostSessionMessage(ctx, HostProjectID, bot.SessionID, text, modePtr, attachments)
	if err != nil {
		s.releaseBotActive(bot.ID)
		return SendBotMessageResult{}, err
	}

	res := SendBotMessageResult{}
	if queued != nil {
		s.releaseBotActive(bot.ID)
		res.Queued = queued
		res.WaitingFor = queued.WaitingFor
	} else {
		res.Message = &msg
	}

	s.events.PublishBotUpdated(s.enrichBot(ctx, bot))
	return res, nil
}

// StopBot cancels any running turn on the bot's session and releases its computer active mark.
func (s *Service) StopBot(ctx context.Context, botID string) (Bot, error) {
	bot, err := s.store.GetBot(ctx, botID)
	if err != nil {
		return Bot{}, err
	}
	if bot.SessionID != "" {
		if exists, _ := s.projectStore.Has(ctx, HostProjectID); exists {
			if cerr := s.projects.CancelSession(ctx, HostProjectID, bot.SessionID, false); cerr != nil {
				s.logger.Debug("cancel bot session returned error", "bot_id", bot.ID, "err", cerr)
			}
		}
	}
	s.releaseAllBotActive(bot.ID)
	enriched := s.enrichBot(ctx, bot)
	s.events.PublishBotUpdated(enriched)
	return enriched, nil
}

// GetSettings returns the global Bots settings.
func (s *Service) GetSettings(ctx context.Context) (BotsSettings, error) {
	return s.store.GetSettings(ctx)
}

// UpdateSettings validates and updates global Bots settings, publishing settings.updated.
func (s *Service) UpdateSettings(ctx context.Context, in UpdateSettingsInput) (BotsSettings, error) {
	if in.Timezone != nil {
		if _, err := scheduler.LoadLocation(*in.Timezone); err != nil {
			return BotsSettings{}, fmt.Errorf("%w: %v", ErrInvalid, err)
		}
	}
	if in.HubBotID != nil && strings.TrimSpace(*in.HubBotID) != "" {
		hubID := strings.TrimSpace(*in.HubBotID)
		role := RoleHub
		if _, err := s.UpdateBot(ctx, hubID, UpdateBotInput{Role: &role}); err != nil {
			return BotsSettings{}, err
		}
	}
	settings, err := s.store.UpdateSettings(ctx, in)
	if err != nil {
		return BotsSettings{}, err
	}
	if in.MaxConcurrent != nil {
		if err := s.syncHostConcurrency(ctx); err != nil {
			return BotsSettings{}, fmt.Errorf("apply max_concurrent: %w", err)
		}
	}
	s.events.PublishSettingsUpdated(settings)
	return settings, nil
}

// ListRoutines lists all routines owned by botID.
func (s *Service) ListRoutines(ctx context.Context, botID string) ([]BotRoutine, error) {
	if _, err := s.store.GetBot(ctx, botID); err != nil {
		return nil, err
	}
	return s.store.ListRoutines(ctx, botID)
}

// CreateRoutine validates cron/timezone, generates a webhook secret when needed,
// computes schedule_summary and initial next_run_at, persists the routine, and
// publishes routine.updated and bot.updated.
func (s *Service) CreateRoutine(ctx context.Context, botID string, in CreateRoutineInput) (RoutineWithSecret, error) {
	if _, err := s.store.GetBot(ctx, botID); err != nil {
		return RoutineWithSecret{}, err
	}
	if in.TriggerKind == "" {
		in.TriggerKind = TriggerCron
	}
	if !in.TriggerKind.Valid() {
		return RoutineWithSecret{}, fmt.Errorf("%w: invalid trigger_kind %q", ErrInvalid, in.TriggerKind)
	}

	settings, err := s.store.GetSettings(ctx)
	if err != nil {
		return RoutineWithSecret{}, err
	}
	tz := strings.TrimSpace(in.Timezone)
	if tz == "" {
		tz = settings.Timezone
	}
	loc, err := scheduler.LoadLocation(tz)
	if err != nil {
		return RoutineWithSecret{}, fmt.Errorf("%w: %v", ErrInvalid, err)
	}
	in.Timezone = tz

	var plaintextSecret string
	switch in.TriggerKind {
	case TriggerCron:
		if strings.TrimSpace(in.CronExpr) == "" {
			return RoutineWithSecret{}, fmt.Errorf("%w: cron_expr is required for cron routines", ErrInvalid)
		}
		if err := scheduler.ValidateMinInterval(in.CronExpr, scheduler.MinCronInterval); err != nil {
			return RoutineWithSecret{}, fmt.Errorf("%w: %v", ErrInvalid, err)
		}
		sched, err := scheduler.ParseCron(in.CronExpr)
		if err != nil {
			return RoutineWithSecret{}, fmt.Errorf("%w: %v", ErrInvalid, err)
		}
		if strings.TrimSpace(in.ScheduleSummary) == "" {
			in.ScheduleSummary = scheduler.HumanSummary(in.CronExpr)
		}
		next, err := sched.Next(s.now().UTC(), loc)
		if err != nil {
			return RoutineWithSecret{}, fmt.Errorf("%w: %v", ErrInvalid, err)
		}
		in.NextRunAt = Stamp(next.UTC())
	case TriggerWebhook:
		plaintext, shaHex, err := scheduler.GenerateWebhookSecret()
		if err != nil {
			return RoutineWithSecret{}, err
		}
		plaintextSecret = plaintext
		in.WebhookSecretSHA = shaHex
		if strings.TrimSpace(in.ScheduleSummary) == "" {
			in.ScheduleSummary = "Webhook trigger"
		}
	case TriggerEvent:
		if err := validateEventFilter(in.EventFilter); err != nil {
			return RoutineWithSecret{}, err
		}
		if strings.TrimSpace(in.ScheduleSummary) == "" {
			in.ScheduleSummary = "Event: " + strings.TrimSpace(in.EventFilter["event_type"])
		}
	}

	routine, err := s.store.CreateRoutine(ctx, botID, in)
	if err != nil {
		return RoutineWithSecret{}, err
	}
	s.events.PublishRoutineUpdated(routine)
	s.publishBotRefresh(ctx, botID)
	return RoutineWithSecret{Routine: routine, WebhookSecret: plaintextSecret}, nil
}

// UpdateRoutine validates schedule/timezone edits, recomputes next_run_at when needed,
// persists the update, and publishes routine.updated and bot.updated.
func (s *Service) UpdateRoutine(ctx context.Context, botID, routineID string, in UpdateRoutineInput) (BotRoutine, error) {
	cur, err := s.store.GetRoutine(ctx, routineID)
	if err != nil {
		return BotRoutine{}, err
	}
	if cur.BotID != botID {
		return BotRoutine{}, ErrNotFound
	}

	kind := cur.TriggerKind
	if in.TriggerKind != nil {
		if !in.TriggerKind.Valid() {
			return BotRoutine{}, fmt.Errorf("%w: invalid trigger_kind %q", ErrInvalid, *in.TriggerKind)
		}
		kind = *in.TriggerKind
	}
	tz := cur.Timezone
	if in.Timezone != nil {
		tz = strings.TrimSpace(*in.Timezone)
		if _, err := scheduler.LoadLocation(tz); err != nil {
			return BotRoutine{}, fmt.Errorf("%w: %v", ErrInvalid, err)
		}
	}
	cronExpr := cur.CronExpr
	if in.CronExpr != nil {
		cronExpr = strings.TrimSpace(*in.CronExpr)
	}

	if kind == TriggerEvent && (in.TriggerKind != nil || in.EventFilter != nil) {
		filter := cur.EventFilter
		if in.EventFilter != nil {
			filter = *in.EventFilter
		}
		if err := validateEventFilter(filter); err != nil {
			return BotRoutine{}, err
		}
	}
	if kind == TriggerCron && (in.CronExpr != nil || in.Timezone != nil || in.TriggerKind != nil || in.Enabled != nil) {
		if cronExpr == "" {
			return BotRoutine{}, fmt.Errorf("%w: cron_expr is required for cron routines", ErrInvalid)
		}
		if err := scheduler.ValidateMinInterval(cronExpr, scheduler.MinCronInterval); err != nil {
			return BotRoutine{}, fmt.Errorf("%w: %v", ErrInvalid, err)
		}
		sched, err := scheduler.ParseCron(cronExpr)
		if err != nil {
			return BotRoutine{}, fmt.Errorf("%w: %v", ErrInvalid, err)
		}
		loc, err := scheduler.LoadLocation(tz)
		if err != nil {
			return BotRoutine{}, fmt.Errorf("%w: %v", ErrInvalid, err)
		}
		next, err := sched.Next(s.now().UTC(), loc)
		if err != nil {
			return BotRoutine{}, fmt.Errorf("%w: %v", ErrInvalid, err)
		}
		nextStr := Stamp(next.UTC())
		in.NextRunAt = &nextStr
		if in.ScheduleSummary == nil && in.CronExpr != nil {
			sum := scheduler.HumanSummary(cronExpr)
			in.ScheduleSummary = &sum
		}
	}

	updated, err := s.store.UpdateRoutine(ctx, routineID, in)
	if err != nil {
		return BotRoutine{}, err
	}
	if updated.TriggerKind == TriggerWebhook && !updated.HasWebhookSecret {
		if _, shaHex, gerr := scheduler.GenerateWebhookSecret(); gerr == nil {
			if withHash, serr := s.store.SetRoutineWebhookSecretHash(ctx, routineID, shaHex); serr == nil {
				updated = withHash
			}
		}
	}
	s.events.PublishRoutineUpdated(updated)
	s.publishBotRefresh(ctx, botID)
	return updated, nil
}

// DeleteRoutine removes a routine and publishes routine.updated (deleted=true) and bot.updated.
func (s *Service) DeleteRoutine(ctx context.Context, botID, routineID string) error {
	cur, err := s.store.GetRoutine(ctx, routineID)
	if err != nil {
		return err
	}
	if cur.BotID != botID {
		return ErrNotFound
	}
	if err := s.store.DeleteRoutine(ctx, routineID); err != nil {
		return err
	}
	s.events.PublishRoutineDeleted(botID, routineID)
	s.publishBotRefresh(ctx, botID)
	return nil
}

// TestRoutine immediately triggers a manual_test run of a routine via the scheduler.
func (s *Service) TestRoutine(ctx context.Context, botID, routineID string) (BotRoutineRun, error) {
	cur, err := s.store.GetRoutine(ctx, routineID)
	if err != nil {
		return BotRoutineRun{}, err
	}
	if cur.BotID != botID {
		return BotRoutineRun{}, ErrNotFound
	}
	rec, err := s.scheduler.TestRoutine(ctx, routineID)
	if err != nil {
		return BotRoutineRun{}, err
	}
	return s.loadOrConvertRun(ctx, rec), nil
}

// RotateRoutineWebhook generates a fresh bearer secret for a routine and persists its SHA-256 hash.
func (s *Service) RotateRoutineWebhook(ctx context.Context, botID, routineID string) (RoutineWithSecret, error) {
	cur, err := s.store.GetRoutine(ctx, routineID)
	if err != nil {
		return RoutineWithSecret{}, err
	}
	if cur.BotID != botID {
		return RoutineWithSecret{}, ErrNotFound
	}
	plaintext, shaHex, err := scheduler.GenerateWebhookSecret()
	if err != nil {
		return RoutineWithSecret{}, err
	}
	updated, err := s.store.SetRoutineWebhookSecretHash(ctx, routineID, shaHex)
	if err != nil {
		return RoutineWithSecret{}, err
	}
	s.events.PublishRoutineUpdated(updated)
	return RoutineWithSecret{Routine: updated, WebhookSecret: plaintext}, nil
}

// ListRoutineRuns returns the newest runs (up to 20) for routineID.
func (s *Service) ListRoutineRuns(ctx context.Context, botID, routineID string) ([]BotRoutineRun, error) {
	cur, err := s.store.GetRoutine(ctx, routineID)
	if err != nil {
		return nil, err
	}
	if cur.BotID != botID {
		return nil, ErrNotFound
	}
	return s.store.ListRoutineRuns(ctx, routineID)
}

// TriggerWebhook verifies the bearer token and dispatches a webhook routine run.
func (s *Service) TriggerWebhook(ctx context.Context, routineID, bearerToken string, body []byte) (BotRoutineRun, error) {
	rec, err := s.scheduler.TriggerWebhook(ctx, routineID, bearerToken, body)
	if errors.Is(err, scheduler.ErrRateLimited) {
		return s.loadOrConvertRun(ctx, rec), ErrRateLimited
	}
	if err != nil {
		return BotRoutineRun{}, err
	}
	return s.loadOrConvertRun(ctx, rec), nil
}

// MatchEvent evaluates and dispatches any enabled event routines matching eventType/attrs.
func (s *Service) MatchEvent(ctx context.Context, eventType string, attrs map[string]string) ([]BotRoutineRun, error) {
	recs, err := s.scheduler.MatchEvent(ctx, eventType, attrs)
	if err != nil {
		return nil, err
	}
	out := make([]BotRoutineRun, len(recs))
	for i, r := range recs {
		out[i] = s.loadOrConvertRun(ctx, r)
	}
	return out, nil
}

// ListLibrary returns Library items for botID matching filter.
func (s *Service) ListLibrary(ctx context.Context, botID string, filter LibraryFilter) ([]BotLibraryItem, error) {
	if _, err := s.store.GetBot(ctx, botID); err != nil {
		return nil, err
	}
	return s.store.ListLibraryItems(ctx, botID, filter)
}

func isHTTPURL(raw string) bool {
	s := strings.TrimSpace(raw)
	if s == "" || hasControlChar(s) {
		return false
	}
	lower := strings.ToLower(s)
	return strings.HasPrefix(lower, "http://") || strings.HasPrefix(lower, "https://")
}

func isSafeRasterDataURL(raw string) bool {
	s := strings.TrimSpace(raw)
	if s == "" || hasControlChar(s) {
		return false
	}
	lower := strings.ToLower(s)
	for _, prefix := range []string{
		"data:image/png;",
		"data:image/jpeg;",
		"data:image/jpg;",
		"data:image/webp;",
		"data:image/gif;",
		"data:image/avif;",
	} {
		if strings.HasPrefix(lower, prefix) {
			return true
		}
	}
	return false
}

func hasControlChar(s string) bool {
	for _, r := range s {
		if r < 32 || r == 127 {
			return true
		}
	}
	return false
}

// hasURIScheme reports whether s starts with a URI scheme (e.g. "javascript:", "data:", "file:")
// or a protocol-relative prefix ("//"), which must never fall through to workspace ResolvePath.
func hasURIScheme(s string) bool {
	if strings.HasPrefix(s, "//") {
		return true
	}
	colon := strings.IndexByte(s, ':')
	if colon <= 0 {
		return false
	}
	for i := 0; i < colon; i++ {
		c := s[i]
		if i == 0 {
			if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')) {
				return false
			}
		} else if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '+' || c == '-' || c == '.') {
			return false
		}
	}
	return true
}

// CreateLibraryItem registers a file, media asset, page, or link in a bot's Library.
func (s *Service) CreateLibraryItem(ctx context.Context, botID string, in CreateLibraryItemInput) (BotLibraryItem, error) {
	target := strings.TrimSpace(in.PathOrURL)
	if target == "" || hasControlChar(target) {
		return BotLibraryItem{}, fmt.Errorf("%w: path_or_url is required", ErrInvalid)
	}
	if in.Kind == LibraryLink {
		if !isHTTPURL(target) {
			return BotLibraryItem{}, fmt.Errorf("%w: link path_or_url must be an http(s) URL", ErrInvalid)
		}
	} else if !isHTTPURL(target) {
		if hasURIScheme(target) {
			return BotLibraryItem{}, fmt.Errorf("%w: invalid library path scheme", ErrInvalid)
		}
		abs, err := s.computer.ResolvePath(target)
		if err != nil {
			return BotLibraryItem{}, fmt.Errorf("%w: invalid library path: %v", ErrInvalid, err)
		}
		if in.SizeBytes == 0 {
			if info, serr := os.Stat(abs); serr == nil && !info.IsDir() {
				in.SizeBytes = info.Size()
			}
		}
	}
	if preview := strings.TrimSpace(in.PreviewURL); preview != "" {
		if hasControlChar(preview) {
			return BotLibraryItem{}, fmt.Errorf("%w: preview_url contains invalid characters", ErrInvalid)
		}
		if len(preview) > 128*1024 {
			return BotLibraryItem{}, fmt.Errorf("%w: preview_url exceeds 128 KiB limit", ErrInvalid)
		}
		if !isHTTPURL(preview) && !isSafeRasterDataURL(preview) {
			if hasURIScheme(preview) {
				return BotLibraryItem{}, fmt.Errorf("%w: preview_url must be http(s), a raster image data URL, or a workspace-relative path", ErrInvalid)
			}
			if _, err := s.computer.ResolvePath(preview); err != nil {
				return BotLibraryItem{}, fmt.Errorf("%w: preview_url must be http(s), a raster image data URL, or a workspace-relative path", ErrInvalid)
			}
		}
	}
	if len(in.PreviewText) > 4096 {
		in.PreviewText = in.PreviewText[:4096]
	}
	item, err := s.store.CreateLibraryItem(ctx, botID, in)
	if err != nil {
		return BotLibraryItem{}, err
	}
	s.events.PublishLibraryUpdated(item)
	s.publishBotRefresh(ctx, botID)
	return item, nil
}

// UpdateLibraryItem updates title/pinned on a Library item owned by botID.
func (s *Service) UpdateLibraryItem(ctx context.Context, botID, itemID string, in UpdateLibraryItemInput) (BotLibraryItem, error) {
	cur, err := s.store.GetLibraryItem(ctx, itemID)
	if err != nil {
		return BotLibraryItem{}, err
	}
	if cur.BotID != botID {
		return BotLibraryItem{}, ErrNotFound
	}
	updated, err := s.store.UpdateLibraryItem(ctx, itemID, in)
	if err != nil {
		return BotLibraryItem{}, err
	}
	s.events.PublishLibraryUpdated(updated)
	return updated, nil
}

// DeleteLibraryItem removes a Library item owned by botID.
func (s *Service) DeleteLibraryItem(ctx context.Context, botID, itemID string) error {
	cur, err := s.store.GetLibraryItem(ctx, itemID)
	if err != nil {
		return err
	}
	if cur.BotID != botID {
		return ErrNotFound
	}
	if err := s.store.DeleteLibraryItem(ctx, itemID); err != nil {
		return err
	}
	s.events.PublishLibraryDeleted(botID, itemID)
	s.publishBotRefresh(ctx, botID)
	return nil
}

// ListHandoffs returns recent Hub-and-Spoke handoffs involving botID.
func (s *Service) ListHandoffs(ctx context.Context, botID string) ([]BotHandoff, error) {
	if _, err := s.store.GetBot(ctx, botID); err != nil {
		return nil, err
	}
	return s.store.ListHandoffsForBot(ctx, botID, 50)
}

// Skills CRUD pass-throughs.
func (s *Service) ListSkills(ctx context.Context) ([]BotSkill, error) {
	return s.store.ListSkills(ctx)
}

func (s *Service) GetSkill(ctx context.Context, id string) (BotSkill, error) {
	return s.store.GetSkill(ctx, id)
}

func (s *Service) CreateSkill(ctx context.Context, in CreateSkillInput) (BotSkill, error) {
	return s.store.CreateSkill(ctx, in)
}

func (s *Service) UpdateSkill(ctx context.Context, id string, in UpdateSkillInput) (BotSkill, error) {
	return s.store.UpdateSkill(ctx, id, in)
}

func (s *Service) DeleteSkill(ctx context.Context, id string) error {
	return s.store.DeleteSkill(ctx, id)
}

// GetComputerStatus returns the current shared computer backend status.
func (s *Service) GetComputerStatus(ctx context.Context) (ComputerStatus, error) {
	st, err := s.computer.Status(ctx)
	if err != nil {
		return ComputerStatus{}, err
	}
	return toComputerStatus(st), nil
}

// WakeComputer wakes the shared computer backend and publishes computer.status.
func (s *Service) WakeComputer(ctx context.Context) (ComputerStatus, error) {
	st, err := s.computer.Wake(ctx)
	if err != nil {
		return ComputerStatus{}, err
	}
	out := toComputerStatus(st)
	s.events.PublishComputerStatus(out)
	return out, nil
}

// ResetComputerTemp clears the shared computer tmp/ directory and publishes computer.status.
func (s *Service) ResetComputerTemp(ctx context.Context) (ComputerStatus, error) {
	if err := s.computer.ResetTemp(ctx); err != nil {
		return ComputerStatus{}, err
	}
	out, err := s.GetComputerStatus(ctx)
	if err != nil {
		return ComputerStatus{}, err
	}
	s.events.PublishComputerStatus(out)
	return out, nil
}

// ensureBotSession guarantees that the host project and the bot's main session exist.
func (s *Service) ensureBotSession(ctx context.Context, bot Bot) (Bot, error) {
	if err := s.EnsureHostProject(ctx); err != nil {
		return Bot{}, err
	}
	if bot.SessionID != "" {
		if _, err := s.projects.GetSession(ctx, HostProjectID, bot.SessionID); err == nil {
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

// --- Scheduler Store Adapter & Executor ---

type schedulerStoreAdapter struct {
	svc *Service
}

func (a *schedulerStoreAdapter) RecoverInterruptedRuns(ctx context.Context) error {
	_, err := a.svc.store.RecoverInterruptedRuns(ctx)
	return err
}

func (a *schedulerStoreAdapter) GetLimits(ctx context.Context) (scheduler.Limits, error) {
	st, err := a.svc.store.GetSettings(ctx)
	if err != nil {
		return scheduler.Limits{}, err
	}
	return scheduler.Limits{
		PerRoutineHourly: st.PerRoutineHourlyLimit,
		GlobalHourly:     st.HourlyRoutineLimit,
	}, nil
}

func (a *schedulerStoreAdapter) ListEnabledRoutines(ctx context.Context, kind scheduler.TriggerKind) ([]scheduler.RoutineRecord, error) {
	if !a.botsEnabled(ctx) {
		return nil, nil // Bots turned off: no routine fires (F6)
	}
	all, err := a.svc.store.ListAllEnabledRoutines(ctx)
	if err != nil {
		return nil, err
	}
	want := RoutineTriggerKind(kind)
	out := make([]scheduler.RoutineRecord, 0, len(all))
	for _, r := range all {
		if want != "" && r.TriggerKind != want {
			continue
		}
		out = append(out, toSchedulerRoutine(r))
	}
	return out, nil
}

func (a *schedulerStoreAdapter) GetRoutine(ctx context.Context, routineID string) (scheduler.RoutineRecord, error) {
	r, err := a.svc.store.GetRoutine(ctx, routineID)
	if err != nil {
		return scheduler.RoutineRecord{}, err
	}
	rec := toSchedulerRoutine(r)
	if !a.botsEnabled(ctx) {
		rec.Enabled = false // webhooks of a turned-off Bots answer "routine disabled"
	}
	return rec, nil
}

func (a *schedulerStoreAdapter) botsEnabled(ctx context.Context) bool {
	st, err := a.svc.store.GetSettings(ctx)
	return err == nil && st.Enabled
}

func (a *schedulerStoreAdapter) CountRunsSince(ctx context.Context, routineID string, since time.Time) (int, error) {
	return a.svc.store.CountRunsSince(ctx, since, routineID)
}

func (a *schedulerStoreAdapter) CreateRun(ctx context.Context, run scheduler.RunRecord) (scheduler.RunRecord, error) {
	in := BotRoutineRun{
		ID:             run.ID,
		RoutineID:      run.RoutineID,
		BotID:          run.BotID,
		TriggerSource:  fromSchedulerTriggerSource(run.TriggerSource),
		Status:         fromSchedulerRunStatus(run.Status),
		PayloadPreview: truncateText(run.Payload, 500),
		Summary:        run.Summary,
		Error:          run.ErrorMessage,
		StartedAt:      Stamp(run.StartedAt),
	}
	if run.FinishedAt != nil {
		in.FinishedAt = Stamp(*run.FinishedAt)
	}
	stored, err := a.svc.store.RecordRoutineRun(ctx, in)
	if err != nil {
		return scheduler.RunRecord{}, err
	}
	a.svc.events.PublishRoutineRun(stored)
	run.ID = stored.ID
	return run, nil
}

func (a *schedulerStoreAdapter) UpdateRun(ctx context.Context, run scheduler.RunRecord) error {
	status := fromSchedulerRunStatus(run.Status)
	patch := UpdateRoutineRunInput{
		Status:  &status,
		Summary: &run.Summary,
		Error:   &run.ErrorMessage,
	}
	if run.FinishedAt != nil {
		fin := Stamp(*run.FinishedAt)
		patch.FinishedAt = &fin
	}
	updated, err := a.svc.store.UpdateRoutineRun(ctx, run.ID, patch)
	if err != nil {
		return err
	}
	a.svc.events.PublishRoutineRun(updated)
	return nil
}

func (a *schedulerStoreAdapter) UpdateRoutineSchedule(ctx context.Context, routineID string, lastRunAt, nextRunAt *time.Time, lastStatus scheduler.RunStatus) error {
	patch := UpdateRoutineInput{}
	if lastRunAt != nil {
		s := Stamp(*lastRunAt)
		patch.LastRunAt = &s
	}
	if nextRunAt != nil {
		s := Stamp(*nextRunAt)
		patch.NextRunAt = &s
	}
	if lastStatus != "" {
		st := fromSchedulerRunStatus(lastStatus)
		patch.LastStatus = &st
	}
	updated, err := a.svc.store.UpdateRoutine(ctx, routineID, patch)
	if err != nil {
		return err
	}
	a.svc.events.PublishRoutineUpdated(updated)
	return nil
}

type schedulerExecutor struct {
	svc *Service
}

func (e *schedulerExecutor) ExecuteRoutine(ctx context.Context, routine scheduler.RoutineRecord, run scheduler.RunRecord, wrappedPayload string) (scheduler.ExecutionResult, error) {
	bot, err := e.svc.store.GetBot(ctx, routine.BotID)
	if err != nil {
		return scheduler.ExecutionResult{}, err
	}
	if !bot.Enabled {
		return scheduler.ExecutionResult{}, ErrBotDisabled
	}

	settings, err := e.svc.store.GetSettings(ctx)
	if err != nil {
		return scheduler.ExecutionResult{}, err
	}
	if !settings.Enabled {
		return scheduler.ExecutionResult{}, ErrBotsDisabled
	}
	policy := bot.UnattendedPolicy
	if !policy.Valid() {
		policy = settings.DefaultUnattendedPolicy
	}
	if !policy.Valid() {
		policy = UnattendedDraftOnly
	}

	var skillText string
	if routine.SkillID != "" {
		if sk, err := e.svc.store.GetSkill(ctx, routine.SkillID); err == nil {
			skillText = fmt.Sprintf("Skill playbook (%s): %s\n%s", sk.Name, sk.Description, strings.TrimSpace(sk.InstructionsMD))
			if sk.RequiresApproval && policy == UnattendedAutopilot {
				policy = UnattendedSupervised // a skill that requires approval never runs on autopilot
			}
		}
	}

	prompt, mode := buildRoutinePrompt(routine, run, policy, skillText, wrappedPayload)

	res, err := e.svc.SendMessage(ctx, bot.ID, prompt, mode, nil)
	if err != nil {
		return scheduler.ExecutionResult{}, err
	}

	if res.Message != nil && res.Message.ID > 0 {
		msgID := res.Message.ID
		if updatedRun, uerr := e.svc.store.UpdateRoutineRun(ctx, run.ID, UpdateRoutineRunInput{
			TurnMessageID: &msgID,
		}); uerr == nil {
			e.svc.events.PublishRoutineRun(updatedRun)
		}
		return scheduler.ExecutionResult{
			Summary: fmt.Sprintf("Dispatched routine %q turn (message #%d) on %s", routine.Name, msgID, bot.Name),
		}, nil
	}
	return scheduler.ExecutionResult{
		Summary: fmt.Sprintf("Queued routine %q turn on %s", routine.Name, bot.Name),
	}, nil
}

func buildRoutinePrompt(routine scheduler.RoutineRecord, run scheduler.RunRecord, policy UnattendedPolicy, skillText, wrappedPayload string) (prompt string, mode string) {
	var b strings.Builder
	switch policy {
	case UnattendedDraftOnly:
		// Draft only runs read-only (Ask mode, enforced in the tool gate): no file writes, no writing
		// commands, no delegation; the draft is the reply, memory under the bot's folder, or a Library item.
		mode = projectstore.ModeAsk
		b.WriteString(draftPolicyHeader + "\n")
		b.WriteString("You are running an unattended routine under DRAFT ONLY policy, in read-only mode: you cannot write files, run commands that change anything, or message or delegate to other bots. ")
		b.WriteString("Investigate with read-only tools and write your draft as your reply; you may publish it with publish_library_item.\n\n")
	case UnattendedSupervised:
		// Supervised runs in Agent mode with approvals forced on (Ask first), whatever the bot's access mode.
		mode = projectstore.ModeAgent
		b.WriteString(supervisedPolicyHeader + "\n")
		b.WriteString("You are running an unattended routine under SUPERVISED policy. Every write and command waits for the owner's approval card.\n\n")
	case UnattendedAutopilot:
		mode = projectstore.ModeAutopilot
		b.WriteString(autopilotPolicyHeader + "\n")
		b.WriteString("You are running an unattended routine under AUTOPILOT policy. Carry out the routine instruction thoroughly and publish any outputs to your Library.\n\n")
	default:
		mode = projectstore.ModeAgent
	}

	fmt.Fprintf(&b, "[Routine Run: %s (routine_id=%s, run_id=%s, trigger=%s)]\n",
		routine.Name, routine.ID, run.ID, fromSchedulerTriggerSource(run.TriggerSource))
	if RoutineNotifyOn(routine.NotifyOn) == NotifyChangesOnly {
		b.WriteString("If nothing meaningful changed since the last run, respond briefly with 'No changes' and avoid unnecessary actions.\n")
	}
	if skillText != "" {
		b.WriteString("\n")
		b.WriteString(skillText)
		b.WriteString("\n")
	}
	b.WriteString("\nInstruction:\n")
	b.WriteString(strings.TrimSpace(routine.Instruction))
	if strings.TrimSpace(wrappedPayload) != "" {
		b.WriteString("\n\n")
		b.WriteString(wrappedPayload)
	}
	return b.String(), mode
}

// --- Conversion helpers ---

func toComputerStatus(st computer.Status) ComputerStatus {
	active := st.ActiveBots
	if active == nil {
		active = []string{}
	}
	return ComputerStatus{
		BackendKind:   st.BackendKind,
		State:         ComputerState(st.State),
		WorkspacePath: st.WorkspacePath,
		HostProjectID: st.HostProjectID,
		ActiveBots:    active,
		ActiveProcs:   st.ActiveProcs,
		DiskUsedBytes: st.DiskUsedBytes,
		LastActiveAt:  st.LastActiveAt,
		Error:         st.Error,
	}
}

func mapSessionState(state string) BotState {
	switch state {
	case projectstore.SessionWorking:
		return StateWorking
	case projectstore.SessionWaiting:
		return StateWaiting
	case projectstore.SessionQueued:
		return StateQueued
	case projectstore.SessionFailed:
		return StateFailed
	case projectstore.SessionStopped:
		return StateStopped
	default:
		return StateIdle
	}
}

func toSchedulerRoutine(r BotRoutine) scheduler.RoutineRecord {
	rec := scheduler.RoutineRecord{
		ID:               r.ID,
		BotID:            r.BotID,
		Name:             r.Name,
		Instruction:      r.Instruction,
		SkillID:          r.SkillID,
		TriggerKind:      scheduler.TriggerKind(r.TriggerKind),
		CronExpr:         r.CronExpr,
		Timezone:         r.Timezone,
		WebhookSecretSHA: r.WebhookSecretSHA,
		EventFilter:      r.EventFilter,
		NotifyOn:         string(r.NotifyOn),
		Enabled:          r.Enabled,
	}
	if t, ok := parseStamp(r.LastRunAt); ok {
		rec.LastRunAt = &t
	}
	if t, ok := parseStamp(r.NextRunAt); ok {
		rec.NextRunAt = &t
	}
	return rec
}

func fromSchedulerTriggerSource(src scheduler.TriggerSource) RoutineTriggerSource {
	switch src {
	case scheduler.TriggerSourceCron:
		return SourceSchedule
	case scheduler.TriggerSourceWebhook:
		return SourceWebhook
	case scheduler.TriggerSourceEvent:
		return SourceEvent
	case scheduler.TriggerSourceManualTest:
		return SourceManualTest
	default:
		return SourceSchedule
	}
}

func fromSchedulerRunStatus(st scheduler.RunStatus) RoutineRunStatus {
	switch st {
	case scheduler.RunStatusRunning:
		return RunRunning
	case scheduler.RunStatusSucceeded:
		return RunSucceeded
	case scheduler.RunStatusSkippedRateLimit:
		return RunSkippedRateLimit
	case scheduler.RunStatusFailed, scheduler.RunStatusInterrupted:
		return RunFailed
	default:
		return RunFailed
	}
}

func parseStamp(raw string) (time.Time, bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return time.Time{}, false
	}
	if t, err := time.Parse(time.RFC3339Nano, raw); err == nil {
		return t.UTC(), true
	}
	if t, err := time.Parse(time.RFC3339, raw); err == nil {
		return t.UTC(), true
	}
	return time.Time{}, false
}

func lastMessageSnippet(msgs []projectstore.Message) string {
	for i := len(msgs) - 1; i >= 0; i-- {
		for _, blk := range msgs[i].Content {
			if blk.Type == "text" && blk.Text != nil {
				text := strings.Join(strings.Fields(*blk.Text), " ")
				if text != "" {
					return truncateText(text, 200)
				}
			}
		}
	}
	return ""
}

func truncateText(s string, maxRunes int) string {
	s = strings.TrimSpace(s)
	if maxRunes <= 0 {
		return ""
	}
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	return string(runes[:maxRunes]) + "…"
}
