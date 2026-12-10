package extensions

import (
	"context"
	"fmt"
	"mime"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/eventbus"
	"github.com/ndolinschi/Octo/apps/harness/internal/middleware"
)

func (m *Manager) registerHooksAndSubs(rec Record, w BackendWorker) error {
	if m.opts.Pipeline != nil && w != nil {
		for _, h := range rec.Manifest.MiddlewareHooks {
			hookName := h.Hook
			if !rec.Manifest.HasPermission("middleware:" + hookName) {
				return fmt.Errorf("%w: missing middleware permission for %q", ErrPermissionDenied, hookName)
			}
			if h.FailMode == middleware.FailClosed && !rec.Manifest.HasPermission(PermMiddlewareHardGate) {
				return fmt.Errorf("%w: failMode closed requires %q", ErrPermissionDenied, PermMiddlewareHardGate)
			}
			if err := m.opts.Pipeline.Register(middleware.Registration{
				OwnerID:  rec.ID,
				Hook:     hookName,
				Priority: h.Priority,
				Timeout:  time.Duration(h.TimeoutMs) * time.Millisecond,
				FailMode: h.FailMode,
				Handler: func(ctx context.Context, payload any) (middleware.Result, error) {
					return w.InvokeHook(ctx, hookName, payload)
				},
			}); err != nil {
				return err
			}
		}
	}
	if len(rec.Manifest.SubscribedEvents) > 0 {
		if !rec.Manifest.HasPermission(PermEventsSubscribe) {
			return fmt.Errorf("%w: subscribedEvents requires %q permission", ErrPermissionDenied, PermEventsSubscribe)
		}
		if m.opts.Bus != nil && w != nil {
			pluginID := rec.ID
			selfSource := "plugin:" + pluginID
			m.opts.Bus.Subscribe(pluginID, rec.Manifest.SubscribedEvents, eventbus.DefaultBuffer, func(env eventbus.Envelope) {
				if env.Source == selfSource {
					return
				}
				ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
				defer cancel()
				_ = w.DeliverEvent(ctx, env)
			})
		}
	}
	return nil
}

func (m *Manager) unregisterHooksAndSubs(id string) {
	if m.opts.Pipeline != nil {
		m.opts.Pipeline.UnregisterOwner(id)
	}
	if m.opts.Bus != nil {
		m.opts.Bus.UnsubscribeOwner(id)
	}
}

func (m *Manager) stopPlugin(ctx context.Context, id string) {
	m.unregisterHooksAndSubs(id)
	m.mu.Lock()
	w := m.workers[id]
	delete(m.workers, id)
	m.mu.Unlock()
	if w != nil {
		_ = w.Close(ctx)
	}
}

func (m *Manager) handleWorkerCrash(id string, crashed BackendWorker, crashErr error) {
	unlock := m.lockOp(id)
	defer unlock()

	m.mu.Lock()
	if m.closed || m.workers[id] != crashed {
		m.mu.Unlock()
		return
	}
	delete(m.workers, id)
	m.mu.Unlock()

	m.unregisterHooksAndSubs(id)
	_ = crashed.Close(context.Background())

	rec, ok := m.store.Get(id)
	if !ok {
		return
	}
	rec.Status = StatusError
	rec.Enabled = false
	rec.LastError = crashErr.Error()
	rec.UpdatedAt = m.opts.Now().UTC()
	_ = m.store.Put(rec)
	m.emit(eventbus.TopicPluginError, "", "", map[string]any{
		"id":       id,
		"pluginId": id,
		"error":    crashErr.Error(),
	})
}

func (m *Manager) failValidation(rec Record, validationErrors []string) (Record, error) {
	summary := strings.Join(validationErrors, "; ")
	err := fmt.Errorf("%w: %s", ErrPermissionDenied, summary)
	rec.Status = StatusError
	rec.Enabled = false
	rec.LastError = summary
	rec.ValidationErrors = append([]string(nil), validationErrors...)
	rec.UpdatedAt = m.opts.Now().UTC()
	_ = m.store.Put(rec)
	m.emit(eventbus.TopicPluginError, "", "", map[string]any{
		"id":               rec.ID,
		"pluginId":         rec.ID,
		"error":            summary,
		"validationErrors": rec.ValidationErrors,
		"extension":        rec.Clone(),
	})
	return rec.Clone(), err
}

func (m *Manager) failPlugin(rec Record, err error) (Record, error) {
	rec.Status = StatusError
	rec.Enabled = false
	rec.LastError = err.Error()
	rec.UpdatedAt = m.opts.Now().UTC()
	_ = m.store.Put(rec)
	m.emit(eventbus.TopicPluginError, "", "", map[string]any{
		"id":       rec.ID,
		"pluginId": rec.ID,
		"error":    err.Error(),
	})
	return rec.Clone(), err
}

func (m *Manager) reportMiddlewareError(ownerID, hook string, err error) {
	m.emit(eventbus.TopicPluginError, "", "", map[string]any{
		"id":       ownerID,
		"pluginId": ownerID,
		"hook":     hook,
		"error":    err.Error(),
	})
}

func (m *Manager) emitLifecycle(topic string, rec Record) {
	m.emit(topic, "", "", map[string]any{
		"id":        rec.ID,
		"pluginId":  rec.ID,
		"version":   rec.Version,
		"extension": rec.Clone(),
	})
}

func (m *Manager) emit(topic, projectID, sessionID string, payload any) {
	if m.opts.Bus == nil {
		return
	}
	m.opts.Bus.Publish(eventbus.Envelope{
		Type:      topic,
		Source:    "harness",
		ProjectID: projectID,
		SessionID: sessionID,
		Payload:   payload,
	})
}

func (m *Manager) lockOp(id string) func() {
	m.opMuMap.Lock()
	mu, ok := m.opLocks[id]
	if !ok {
		mu = &sync.Mutex{}
		m.opLocks[id] = mu
	}
	m.opMuMap.Unlock()
	mu.Lock()
	return mu.Unlock
}

func (m *Manager) isClosed() bool {
	m.mu.RLock()
	c := m.closed
	m.mu.RUnlock()
	return c
}

func (m *Manager) worker(id string) BackendWorker {
	m.mu.RLock()
	w := m.workers[id]
	m.mu.RUnlock()
	return w
}

func cleanAssetSubpath(relPath string) (string, error) {
	if relPath == "" || strings.ContainsRune(relPath, '\x00') || strings.ContainsRune(relPath, '\\') || strings.HasPrefix(relPath, "/") {
		return "", fmt.Errorf("%w: unsafe asset path %q", ErrZipPathTraversal, relPath)
	}
	if len(relPath) >= 2 && relPath[1] == ':' {
		return "", fmt.Errorf("%w: unsafe asset path %q", ErrZipPathTraversal, relPath)
	}
	for _, seg := range strings.Split(relPath, "/") {
		if seg == ".." || seg == "." || seg == "" || strings.HasPrefix(seg, ".") {
			return "", fmt.Errorf("%w: unsafe asset path %q", ErrZipPathTraversal, relPath)
		}
	}
	clean := path.Clean(relPath)
	clean = strings.TrimPrefix(clean, "frontend/")
	if clean == "" || clean == "." || clean == "frontend" {
		return "", fmt.Errorf("%w: unsafe asset path %q", ErrZipPathTraversal, relPath)
	}
	return clean, nil
}

func assetContentType(filePath string) string {
	switch strings.ToLower(filepath.Ext(filePath)) {
	case ".js", ".mjs":
		return "text/javascript; charset=utf-8"
	case ".css":
		return "text/css; charset=utf-8"
	case ".json":
		return "application/json; charset=utf-8"
	case ".svg":
		return "image/svg+xml"
	default:
		if mt := mime.TypeByExtension(filepath.Ext(filePath)); mt != "" {
			return mt
		}
		return "application/octet-stream"
	}
}
