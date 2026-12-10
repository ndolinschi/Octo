package extensions

import (
	"context"
	"fmt"

	"github.com/ndolinschi/Octo/apps/harness/internal/eventbus"
)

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
	m.emitModesUpdated(id, rec, "plugin_deactivated")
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
	m.emitModesUpdated(id, rec, "plugin_error")
	return rec.Clone(), nil
}

// emitModesUpdated emits modes.updated when the plugin contributes modes, so mode pickers refresh after a
// lifecycle change (reason: plugin_activated, plugin_deactivated, plugin_error, plugin_uninstalled).
func (m *Manager) emitModesUpdated(id string, rec Record, reason string) {
	if len(rec.Manifest.Modes) > 0 {
		m.emit(eventbus.TopicModesUpdated, "", "", map[string]any{"pluginId": id, "reason": reason})
	}
}
