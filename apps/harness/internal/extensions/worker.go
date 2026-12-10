package extensions

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/eventbus"
	"github.com/ndolinschi/Octo/apps/harness/internal/middleware"
	"github.com/ndolinschi/Octo/apps/harness/internal/proctree"
)

const (
	defaultShutdownGrace  = 2 * time.Second
	defaultRestartBackoff = 50 * time.Millisecond
	crashWindow           = 60 * time.Second
	crashLimit            = 3
)

// BackendWorker runs an extension's backend runtime.
type BackendWorker interface {
	Start(ctx context.Context) error
	InvokeHook(ctx context.Context, hook string, payload any) (middleware.Result, error)
	DeliverEvent(ctx context.Context, env eventbus.Envelope) error
	CallRPC(ctx context.Context, method string, params json.RawMessage) (json.RawMessage, error)
	CallTool(ctx context.Context, name string, input json.RawMessage, meta ToolCallMeta) (output string, isError bool, err error)
	UpdateConfig(ctx context.Context, cfg map[string]any) error
	Close(ctx context.Context) error
}

// WorkerOptions configures a ProcessWorker.
type WorkerOptions struct {
	Manifest       Manifest
	InstallDir     string
	DataDir        string
	Config         map[string]any
	Children       *proctree.Ledger
	OnEmit         func(pluginID string, env eventbus.Envelope) error
	OnCrash        func(pluginID string, err error)
	OnLog          func(pluginID, level, message string, fields map[string]any)
	ShutdownGrace  time.Duration
	RestartBackoff time.Duration
	Now            func() time.Time
}

// ProcessWorker runs a plugin backend as an isolated child process speaking
// NDJSON JSON-RPC 2.0 over stdin/stdout, with childenv scrubbing, proctree
// tracking, and a 3-crash-in-60s circuit breaker.
type ProcessWorker struct {
	opts WorkerOptions

	baseCtx    context.Context
	baseCancel context.CancelFunc

	mu       sync.Mutex
	started  bool
	closing  bool
	broken   bool
	brokenAt error
	proc     *procInstance
	changed  chan struct{}
	stopCh   chan struct{}
	monDone  chan struct{}
	config   map[string]any
	crashes  []time.Time
}

// NewProcessWorker builds an unstarted ProcessWorker.
func NewProcessWorker(opts WorkerOptions) (*ProcessWorker, error) {
	if opts.Manifest.Backend == nil {
		return nil, fmt.Errorf("%w: manifest has no backend", ErrManifestInvalid)
	}
	if opts.ShutdownGrace <= 0 {
		opts.ShutdownGrace = defaultShutdownGrace
	}
	if opts.RestartBackoff <= 0 {
		opts.RestartBackoff = defaultRestartBackoff
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	baseCtx, baseCancel := context.WithCancel(context.Background())
	return &ProcessWorker{
		opts:       opts,
		baseCtx:    baseCtx,
		baseCancel: baseCancel,
		config:     cloneMap(opts.Config),
		changed:    make(chan struct{}),
		stopCh:     make(chan struct{}),
	}, nil
}

// Start launches the subprocess and runs the initial plugin/initialize handshake.
func (w *ProcessWorker) Start(ctx context.Context) error {
	w.mu.Lock()
	if w.closing || w.broken {
		w.mu.Unlock()
		return fmt.Errorf("%w: worker cannot be started", ErrWorkerFailed)
	}
	if w.started {
		w.mu.Unlock()
		return nil
	}
	cfg := cloneMap(w.config)
	w.mu.Unlock()

	p, err := w.spawnAndInit(ctx, cfg)
	if err != nil {
		return err
	}

	w.mu.Lock()
	if w.closing {
		w.mu.Unlock()
		w.terminateProc(p, w.opts.ShutdownGrace)
		w.opts.Children.Remove(p.pid)
		return fmt.Errorf("%w: worker closed during startup", ErrWorkerFailed)
	}
	w.started = true
	w.proc = p
	w.monDone = make(chan struct{})
	w.broadcastLocked()
	w.mu.Unlock()

	go w.monitor(p)
	return nil
}

// InvokeHook dispatches middleware/invoke to the worker process.
func (w *ProcessWorker) InvokeHook(ctx context.Context, hook string, payload any) (middleware.Result, error) {
	c, err := w.awaitConn(ctx)
	if err != nil {
		return middleware.Result{}, err
	}
	resRaw, err := c.call(ctx, "middleware/invoke", map[string]any{
		"hook":    hook,
		"payload": payload,
	})
	if err != nil {
		return middleware.Result{}, err
	}
	return decodeMiddlewareResult(hook, resRaw, payload)
}

// DeliverEvent pushes an eventbus Envelope via JSON-RPC notification.
func (w *ProcessWorker) DeliverEvent(ctx context.Context, env eventbus.Envelope) error {
	c, err := w.awaitConn(ctx)
	if err != nil {
		return err
	}
	return c.notify("event/deliver", map[string]any{"event": env})
}

// CallRPC invokes rpc/handle on the worker process.
func (w *ProcessWorker) CallRPC(ctx context.Context, method string, params json.RawMessage) (json.RawMessage, error) {
	c, err := w.awaitConn(ctx)
	if err != nil {
		return nil, err
	}
	return c.call(ctx, "rpc/handle", map[string]any{
		"method": method,
		"params": params,
	})
}

// CallTool invokes tool/call on the worker process for a manifest-declared plugin tool.
func (w *ProcessWorker) CallTool(ctx context.Context, name string, input json.RawMessage, meta ToolCallMeta) (string, bool, error) {
	c, err := w.awaitConn(ctx)
	if err != nil {
		return "", false, err
	}
	if len(input) == 0 {
		input = json.RawMessage(`{}`)
	}
	resRaw, err := c.call(ctx, "tool/call", map[string]any{
		"name":    name,
		"input":   input,
		"context": meta,
	})
	if err != nil {
		return "", false, err
	}
	return decodeToolCallResult(resRaw)
}

// UpdateConfig pushes updated config to the worker and saves it for restarts.
func (w *ProcessWorker) UpdateConfig(ctx context.Context, cfg map[string]any) error {
	cloned := cloneMap(cfg)
	c, err := w.awaitConn(ctx)
	if err != nil {
		return err
	}
	if _, err := c.call(ctx, "config/update", map[string]any{"config": cloned}); err != nil {
		return err
	}
	w.mu.Lock()
	w.config = cloned
	w.mu.Unlock()
	return nil
}

// Close gracefully asks the worker to shut down, then kills its session if needed.
func (w *ProcessWorker) Close(ctx context.Context) error {
	w.mu.Lock()
	if w.closing {
		monDone := w.monDone
		w.mu.Unlock()
		if monDone != nil {
			<-monDone
		}
		return nil
	}
	w.closing = true
	p := w.proc
	w.proc = nil
	monDone := w.monDone
	close(w.stopCh)
	w.baseCancel()
	w.broadcastLocked()
	w.mu.Unlock()

	if monDone != nil {
		<-monDone
	}
	if p != nil {
		w.gracefulStop(ctx, p)
	}
	return nil
}

func (w *ProcessWorker) broadcastLocked() {
	close(w.changed)
	w.changed = make(chan struct{})
}

func (w *ProcessWorker) awaitConn(ctx context.Context) (*rpcConn, error) {
	for {
		w.mu.Lock()
		if w.closing {
			w.mu.Unlock()
			return nil, fmt.Errorf("%w: worker closed", ErrWorkerFailed)
		}
		if w.broken {
			err := w.brokenAt
			w.mu.Unlock()
			return nil, err
		}
		p := w.proc
		ch := w.changed
		w.mu.Unlock()

		if p != nil && p.conn != nil && !isSignalClosed(p.exited) && p.conn.Err() == nil {
			return p.conn, nil
		}

		select {
		case <-ch:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

func (w *ProcessWorker) monitor(p *procInstance) {
	defer close(w.monDone)
	cur := p
	for {
		var doneCh <-chan struct{}
		if cur.conn != nil {
			doneCh = cur.conn.done
		}
		select {
		case <-w.stopCh:
			return
		case <-cur.exited:
		case <-doneCh:
			if cur.pid > 0 {
				w.terminateProc(cur, w.opts.ShutdownGrace)
			}
		}

		w.mu.Lock()
		if w.closing {
			w.mu.Unlock()
			return
		}
		w.proc = nil
		w.broadcastLocked()
		w.mu.Unlock()

		w.cleanupExitedProc(cur)

		w.mu.Lock()
		if w.closing {
			w.mu.Unlock()
			return
		}
		now := w.opts.Now()
		w.crashes = append(pruneCrashes(w.crashes, now.Add(-crashWindow)), now)
		if len(w.crashes) >= crashLimit {
			err := fmt.Errorf("%w: plugin %s crashed %d times in 60s (%s)", ErrWorkerFailed, w.opts.Manifest.ID, len(w.crashes), cur.describeExit())
			w.broken = true
			w.brokenAt = err
			w.broadcastLocked()
			w.mu.Unlock()
			if w.opts.OnCrash != nil {
				w.opts.OnCrash(w.opts.Manifest.ID, err)
			}
			return
		}
		cfg := cloneMap(w.config)
		crashCount := len(w.crashes)
		w.mu.Unlock()

		slog.Warn("plugin worker exited unexpectedly; restarting", "plugin", w.opts.Manifest.ID, "crashesInWindow", crashCount)
		t := time.NewTimer(w.opts.RestartBackoff)
		select {
		case <-w.stopCh:
			t.Stop()
			return
		case <-t.C:
		}

		ctx, cancel := context.WithTimeout(w.baseCtx, w.initTimeout())
		nextProc, err := w.spawnAndInit(ctx, cfg)
		cancel()
		if err != nil {
			cur = &procInstance{exited: make(chan struct{}), err: err}
			close(cur.exited)
			continue
		}

		w.mu.Lock()
		if w.closing {
			w.mu.Unlock()
			w.terminateProc(nextProc, w.opts.ShutdownGrace)
			w.opts.Children.Remove(nextProc.pid)
			return
		}
		w.proc = nextProc
		w.broadcastLocked()
		w.mu.Unlock()
		cur = nextProc
	}
}

func isSignalClosed(ch <-chan struct{}) bool {
	if ch == nil {
		return true
	}
	select {
	case <-ch:
		return true
	default:
		return false
	}
}
