package extensions

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/childenv"
	"github.com/ndolinschi/Octo/apps/harness/internal/eventbus"
	"github.com/ndolinschi/Octo/apps/harness/internal/proctree"
)

type procInstance struct {
	cmd    *exec.Cmd
	pid    int
	stdin  io.WriteCloser
	stdout *os.File
	stderr *stderrTail
	conn   *rpcConn
	exited chan struct{}
	err    error
}

func (w *ProcessWorker) spawnAndInit(ctx context.Context, cfg map[string]any) (*procInstance, error) {
	spec := w.opts.Manifest.Backend
	command := spec.Command
	if strings.ContainsRune(command, '/') {
		command = filepath.Join(w.opts.InstallDir, filepath.FromSlash(command))
	}
	cmd := exec.Command(command, spec.Args...)
	cmd.Dir = w.opts.InstallDir

	cfgJSON, _ := json.Marshal(cfg)
	extra := map[string]string{
		"OCTO_PLUGIN_ID":       w.opts.Manifest.ID,
		"OCTO_PLUGIN_VERSION":  w.opts.Manifest.Version,
		"OCTO_PLUGIN_DATA_DIR": w.opts.DataDir,
		"OCTO_PLUGIN_CONFIG":   string(cfgJSON),
	}
	cmd.Env = childenv.Build(os.Environ(), extra)
	cmd.WaitDelay = w.opts.ShutdownGrace
	setProcessGroup(cmd)

	stderr := &stderrTail{name: w.opts.Manifest.ID}
	cmd.Stderr = stderr
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, fmt.Errorf("%w: stdin pipe: %v", ErrWorkerFailed, err)
	}
	pr, pw, err := os.Pipe()
	if err != nil {
		_ = stdin.Close()
		return nil, fmt.Errorf("%w: stdout pipe: %v", ErrWorkerFailed, err)
	}
	cmd.Stdout = pw

	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		_ = pr.Close()
		_ = pw.Close()
		return nil, fmt.Errorf("%w: start %s: %v", ErrWorkerFailed, spec.Command, err)
	}
	_ = pw.Close()

	pid := cmd.Process.Pid
	w.opts.Children.Add(pid, "plugin", w.opts.Manifest.ID)

	p := &procInstance{
		cmd:    cmd,
		pid:    pid,
		stdin:  stdin,
		stdout: pr,
		stderr: stderr,
		exited: make(chan struct{}),
	}
	p.conn = newRPCConn(pr, stdin, w.handleNotify)

	go func() {
		p.err = cmd.Wait()
		close(p.exited)
	}()
	go p.conn.serve(func(readErr error) error {
		if readErr != nil {
			if errors.Is(readErr, ErrWorkerFailed) {
				return readErr
			}
			return fmt.Errorf("%w: %v", ErrWorkerFailed, readErr)
		}
		return fmt.Errorf("%w: %s", ErrWorkerFailed, p.describeExit())
	})

	initCtx, cancel := context.WithTimeout(ctx, w.initTimeout())
	defer cancel()
	_, err = p.conn.call(initCtx, "plugin/initialize", map[string]any{
		"pluginId":    w.opts.Manifest.ID,
		"version":     w.opts.Manifest.Version,
		"dataDir":     w.opts.DataDir,
		"config":      cfg,
		"permissions": w.opts.Manifest.Permissions,
	})
	if err != nil {
		w.terminateProc(p, w.opts.ShutdownGrace)
		w.opts.Children.Remove(pid)
		return nil, err
	}
	return p, nil
}

func (w *ProcessWorker) cleanupExitedProc(cur *procInstance) {
	if cur.pid > 0 {
		w.opts.Children.Remove(cur.pid)
		proctree.KillSession(cur.pid, w.opts.ShutdownGrace)
	}
	if cur.conn != nil {
		t := time.NewTimer(100 * time.Millisecond)
		select {
		case <-cur.conn.done:
			t.Stop()
		case <-t.C:
		}
	}
	if cur.stdout != nil {
		_ = cur.stdout.Close()
	}
}

func (w *ProcessWorker) gracefulStop(ctx context.Context, p *procInstance) {
	grace := w.opts.ShutdownGrace
	if dl, ok := ctx.Deadline(); ok {
		if rem := time.Until(dl); rem > 0 && rem < grace {
			grace = rem
		}
	}
	shutCtx, cancel := context.WithTimeout(ctx, min(grace, time.Second))
	_, _ = p.conn.call(shutCtx, "plugin/shutdown", map[string]any{})
	cancel()
	w.terminateProc(p, grace)
	w.opts.Children.Remove(p.pid)
}

func (w *ProcessWorker) terminateProc(p *procInstance, grace time.Duration) {
	_ = p.stdin.Close()
	t := time.NewTimer(grace)
	select {
	case <-p.exited:
		t.Stop()
		if p.pid > 0 {
			proctree.KillSession(p.pid, grace)
		}
	case <-t.C:
		if p.pid > 0 {
			proctree.KillSession(p.pid, grace)
		}
		<-p.exited
	}
	_ = p.stdout.Close()
	p.conn.shutdown(fmt.Errorf("%w: terminated", ErrWorkerFailed))
}

func (w *ProcessWorker) handleNotify(method string, params json.RawMessage) {
	switch method {
	case "event/emit":
		if !w.opts.Manifest.HasPermission(PermEventsEmit) {
			slog.Warn("plugin event/emit denied: missing permission", "plugin", w.opts.Manifest.ID)
			return
		}
		env, ok := parseEmitParams(w.opts.Manifest.ID, params)
		if !ok || !eventbus.ValidPluginTopic(w.opts.Manifest.ID, env.Type) {
			slog.Warn("plugin event/emit rejected: invalid topic", "plugin", w.opts.Manifest.ID, "topic", env.Type)
			return
		}
		if w.opts.OnEmit != nil {
			_ = w.opts.OnEmit(w.opts.Manifest.ID, env)
		}
	case "log":
		var in struct {
			Level   string         `json:"level"`
			Message string         `json:"message"`
			Fields  map[string]any `json:"fields"`
		}
		if json.Unmarshal(params, &in) != nil {
			return
		}
		if w.opts.OnLog != nil {
			w.opts.OnLog(w.opts.Manifest.ID, in.Level, in.Message, in.Fields)
			return
		}
		slog.Info("plugin log", "plugin", w.opts.Manifest.ID, "level", in.Level, "message", in.Message)
	}
}

func (w *ProcessWorker) initTimeout() time.Duration {
	if w.opts.Manifest.Backend != nil && w.opts.Manifest.Backend.TimeoutMs > 0 {
		return time.Duration(w.opts.Manifest.Backend.TimeoutMs) * time.Millisecond
	}
	return 5 * time.Second
}

func (p *procInstance) describeExit() string {
	select {
	case <-p.exited:
	case <-time.After(250 * time.Millisecond):
		return "process closed stdout"
	}
	msg := "process exited"
	if p.err != nil {
		msg = p.err.Error()
	}
	if tail := p.stderr.tail(); tail != "" {
		msg += " (stderr: " + tail + ")"
	}
	return msg
}

func parseEmitParams(pluginID string, raw json.RawMessage) (eventbus.Envelope, bool) {
	var flat struct {
		Type          string          `json:"type"`
		ProjectID     string          `json:"projectId"`
		SessionID     string          `json:"sessionId"`
		CorrelationID string          `json:"correlationId"`
		Payload       any             `json:"payload"`
		Event         json.RawMessage `json:"event"`
	}
	if err := json.Unmarshal(raw, &flat); err != nil {
		return eventbus.Envelope{}, false
	}
	if flat.Type == "" && len(flat.Event) > 0 {
		var nested struct {
			Type          string `json:"type"`
			ProjectID     string `json:"projectId"`
			SessionID     string `json:"sessionId"`
			CorrelationID string `json:"correlationId"`
			Payload       any    `json:"payload"`
		}
		if json.Unmarshal(flat.Event, &nested) == nil {
			flat.Type = nested.Type
			flat.ProjectID = nested.ProjectID
			flat.SessionID = nested.SessionID
			flat.CorrelationID = nested.CorrelationID
			flat.Payload = nested.Payload
		}
	}
	if flat.Type == "" {
		return eventbus.Envelope{}, false
	}
	return eventbus.Envelope{
		Type:          flat.Type,
		Source:        "plugin:" + pluginID,
		ProjectID:     flat.ProjectID,
		SessionID:     flat.SessionID,
		CorrelationID: flat.CorrelationID,
		Payload:       flat.Payload,
	}, true
}

func pruneCrashes(times []time.Time, cutoff time.Time) []time.Time {
	out := times[:0]
	for _, t := range times {
		if !t.Before(cutoff) {
			out = append(out, t)
		}
	}
	return out
}
