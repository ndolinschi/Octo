package extensions

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/eventbus"
	"github.com/ndolinschi/Octo/apps/harness/internal/middleware"
	"github.com/ndolinschi/Octo/apps/harness/internal/proctree"
)

// WorkerFactory creates a BackendWorker for a plugin.
type WorkerFactory func(WorkerOptions) (BackendWorker, error)

// Options configures an extensions Manager.
type Options struct {
	DataDir       string
	Bus           *eventbus.Bus
	Pipeline      *middleware.Pipeline
	Children      *proctree.Ledger
	WorkerFactory WorkerFactory
	Now           func() time.Time
}

// Manager owns plugin installation, state persistence, backend workers,
// middleware hook registrations, and event bus wiring.
type Manager struct {
	opts  Options
	store *StateStore

	opMuMap sync.Mutex
	opLocks map[string]*sync.Mutex

	mu      sync.RWMutex
	closed  bool
	workers map[string]BackendWorker
}

// NewManager opens extension state under opts.DataDir and prepares the Manager.
func NewManager(opts Options) (*Manager, error) {
	store, err := OpenStateStore(opts.DataDir)
	if err != nil {
		return nil, err
	}
	if opts.WorkerFactory == nil {
		opts.WorkerFactory = func(wo WorkerOptions) (BackendWorker, error) {
			return NewProcessWorker(wo)
		}
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	_ = os.RemoveAll(filepath.Join(opts.DataDir, "plugins", ".staging"))

	m := &Manager{
		opts:    opts,
		store:   store,
		opLocks: make(map[string]*sync.Mutex),
		workers: make(map[string]BackendWorker),
	}
	if opts.Pipeline != nil {
		opts.Pipeline.SetErrorReporter(m.reportMiddlewareError)
	}
	return m, nil
}

// Start activates every enabled extension persisted in StateStore. Individual
// activation failures are recorded on that plugin and do not abort startup.
func (m *Manager) Start(ctx context.Context) error {
	for _, rec := range m.store.List() {
		if !rec.Enabled {
			continue
		}
		if _, err := m.Enable(ctx, rec.ID); err != nil {
			slog.Warn("failed to start enabled plugin", "plugin", rec.ID, "err", err)
		}
	}
	return nil
}

// Shutdown unregisters all middleware hooks/event subscriptions and stops all
// active backend workers without holding internal state locks across worker I/O.
func (m *Manager) Shutdown(ctx context.Context) error {
	m.mu.Lock()
	m.closed = true
	workers := m.workers
	m.workers = make(map[string]BackendWorker)
	m.mu.Unlock()

	for _, rec := range m.store.List() {
		if m.opts.Pipeline != nil {
			m.opts.Pipeline.UnregisterOwner(rec.ID)
		}
		if m.opts.Bus != nil {
			m.opts.Bus.UnsubscribeOwner(rec.ID)
		}
	}

	var (
		wg   sync.WaitGroup
		emu  sync.Mutex
		errs []error
	)
	for id, w := range workers {
		if w == nil {
			continue
		}
		wg.Add(1)
		go func(pluginID string, bw BackendWorker) {
			defer wg.Done()
			if err := bw.Close(ctx); err != nil {
				emu.Lock()
				errs = append(errs, fmt.Errorf("close %s: %w", pluginID, err))
				emu.Unlock()
			}
		}(id, w)
	}
	wg.Wait()
	return errors.Join(errs...)
}

// List returns all installed plugin records sorted by ID.
func (m *Manager) List() []Record {
	return m.store.List()
}

// Get returns a single plugin record by ID.
func (m *Manager) Get(id string) (Record, error) {
	rec, ok := m.store.Get(id)
	if !ok {
		return Record{}, fmt.Errorf("%w: plugin %q", ErrNotFound, id)
	}
	return rec, nil
}

// Enable starts the plugin worker (if configured) and registers hooks/events.
func (m *Manager) Enable(ctx context.Context, id string) (Record, error) {
	unlock := m.lockOp(id)
	defer unlock()
	return m.enableLocked(ctx, id)
}

func (m *Manager) enableLocked(ctx context.Context, id string) (Record, error) {
	rec, ok := m.store.Get(id)
	if !ok {
		return Record{}, fmt.Errorf("%w: plugin %q", ErrNotFound, id)
	}
	if m.isClosed() {
		return Record{}, fmt.Errorf("%w: manager closed", ErrWorkerFailed)
	}
	if rec.Status == StatusActive && rec.Enabled && (rec.Manifest.Backend == nil || m.worker(id) != nil) {
		if permErrs := ValidatePermissions(rec.Manifest, rec.InstallDir); len(permErrs) > 0 {
			m.stopPlugin(ctx, id)
			return m.failValidation(rec, permErrs)
		}
		return rec, nil
	}
	// Clean up any stale registrations before re-enabling.
	m.stopPlugin(ctx, id)

	if permErrs := ValidatePermissions(rec.Manifest, rec.InstallDir); len(permErrs) > 0 {
		return m.failValidation(rec, permErrs)
	}

	var w BackendWorker
	if rec.Manifest.Backend != nil {
		dataDir, err := m.store.EnsureDataDir(id)
		if err != nil {
			return m.failPlugin(rec, err)
		}
		var created BackendWorker
		created, err = m.opts.WorkerFactory(WorkerOptions{
			Manifest:   rec.Manifest,
			InstallDir: rec.InstallDir,
			DataDir:    dataDir,
			Config:     cloneMap(rec.Config),
			Children:   m.opts.Children,
			OnEmit:     m.handleWorkerEmit,
			OnCrash: func(pid string, crashErr error) {
				go m.handleWorkerCrash(pid, created, crashErr)
			},
		})
		if err != nil {
			return m.failPlugin(rec, err)
		}
		if err := created.Start(ctx); err != nil {
			_ = created.Close(ctx)
			return m.failPlugin(rec, err)
		}
		w = created
	}

	if err := m.registerHooksAndSubs(rec, w); err != nil {
		m.unregisterHooksAndSubs(id)
		if w != nil {
			_ = w.Close(ctx)
		}
		return m.failPlugin(rec, err)
	}

	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		m.unregisterHooksAndSubs(id)
		if w != nil {
			_ = w.Close(ctx)
		}
		return Record{}, fmt.Errorf("%w: manager closed", ErrWorkerFailed)
	}
	if w != nil {
		m.workers[id] = w
	}
	m.mu.Unlock()

	rec.Status = StatusActive
	rec.Enabled = true
	rec.LastError = ""
	rec.ValidationErrors = nil
	rec.UpdatedAt = m.opts.Now().UTC()
	if err := m.store.Put(rec); err != nil {
		m.stopPlugin(ctx, id)
		return Record{}, err
	}
	m.emitLifecycle(eventbus.TopicPluginActivated, rec)
	if len(rec.Manifest.Modes) > 0 {
		m.emit(eventbus.TopicModesUpdated, "", "", map[string]any{"pluginId": id, "reason": "plugin_activated"})
	}
	return rec.Clone(), nil
}

// Disable stops an active plugin and removes its hooks and subscriptions.
func (m *Manager) Disable(ctx context.Context, id string) (Record, error) {
	unlock := m.lockOp(id)
	defer unlock()

	rec, ok := m.store.Get(id)
	if !ok {
		return Record{}, fmt.Errorf("%w: plugin %q", ErrNotFound, id)
	}
	m.stopPlugin(ctx, id)

	rec.Status = StatusDisabled
	rec.Enabled = false
	rec.UpdatedAt = m.opts.Now().UTC()
	if err := m.store.Put(rec); err != nil {
		return Record{}, err
	}
	m.emitLifecycle(eventbus.TopicPluginDeactivated, rec)
	if len(rec.Manifest.Modes) > 0 {
		m.emit(eventbus.TopicModesUpdated, "", "", map[string]any{"pluginId": id, "reason": "plugin_deactivated"})
	}
	return rec.Clone(), nil
}

// RecordFrontendError persists a runtime frontend activation/permission error
// reported by the UI host, stops the plugin so it never stays green/"active"
// with broken slots, and emits plugin.error.
func (m *Manager) RecordFrontendError(ctx context.Context, id, errMsg string, validationErrors []string) (Record, error) {
	unlock := m.lockOp(id)
	defer unlock()

	rec, ok := m.store.Get(id)
	if !ok {
		return Record{}, fmt.Errorf("%w: plugin %q", ErrNotFound, id)
	}
	m.stopPlugin(ctx, id)

	rec.Status = StatusError
	rec.Enabled = false
	rec.LastError = errMsg
	if len(validationErrors) > 0 {
		rec.ValidationErrors = append([]string(nil), validationErrors...)
	} else if errMsg != "" {
		rec.ValidationErrors = []string{errMsg}
	}
	rec.UpdatedAt = m.opts.Now().UTC()
	if err := m.store.Put(rec); err != nil {
		return Record{}, err
	}
	m.emit(eventbus.TopicPluginError, "", "", map[string]any{
		"id":               rec.ID,
		"pluginId":         rec.ID,
		"error":            rec.LastError,
		"validationErrors": rec.ValidationErrors,
		"extension":        rec.Clone(),
	})
	if len(rec.Manifest.Modes) > 0 {
		m.emit(eventbus.TopicModesUpdated, "", "", map[string]any{"pluginId": id, "reason": "plugin_error"})
	}
	return rec.Clone(), nil
}

// Uninstall disables the plugin, deletes its persisted record and files, and
// emits plugin.uninstalled.
func (m *Manager) Uninstall(ctx context.Context, id string) error {
	unlock := m.lockOp(id)
	defer unlock()

	rec, ok := m.store.Get(id)
	if !ok {
		return fmt.Errorf("%w: plugin %q", ErrNotFound, id)
	}
	m.stopPlugin(ctx, id)

	if err := m.store.Delete(id); err != nil {
		return err
	}
	if rec.InstallDir != "" {
		_ = os.RemoveAll(rec.InstallDir)
	}
	if CheckLegacyConflict(m.opts.DataDir, id) == nil {
		_ = os.RemoveAll(filepath.Join(m.opts.DataDir, "plugins", id))
	}
	m.emit(eventbus.TopicPluginUninstalled, "", "", map[string]any{
		"id":       id,
		"pluginId": id,
		"version":  rec.Version,
	})
	if len(rec.Manifest.Modes) > 0 {
		m.emit(eventbus.TopicModesUpdated, "", "", map[string]any{"pluginId": id, "reason": "plugin_uninstalled"})
	}
	return nil
}
