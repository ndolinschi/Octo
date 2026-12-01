package bots

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/approval"
	"github.com/ndolinschi/Octo/apps/harness/internal/bots/computer"
	"github.com/ndolinschi/Octo/apps/harness/internal/bots/scheduler"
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
