package extensions

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/ndolinschi/Octo/apps/harness/internal/eventbus"
)

// GetConfig returns a plugin's current configuration and JSON schema.
func (m *Manager) GetConfig(id string) (map[string]any, json.RawMessage, error) {
	rec, ok := m.store.Get(id)
	if !ok {
		return nil, nil, fmt.Errorf("%w: plugin %q", ErrNotFound, id)
	}
	return cloneMap(rec.Config), slices.Clone(rec.ConfigSchema), nil
}

// SetConfig updates a plugin's persisted config and notifies any running worker.
func (m *Manager) SetConfig(ctx context.Context, id string, cfg map[string]any) (Record, error) {
	unlock := m.lockOp(id)
	defer unlock()

	rec, ok := m.store.Get(id)
	if !ok {
		return Record{}, fmt.Errorf("%w: plugin %q", ErrNotFound, id)
	}
	cloned := cloneMap(cfg)
	if w := m.worker(id); w != nil {
		if err := w.UpdateConfig(ctx, cloned); err != nil {
			return Record{}, err
		}
	}
	rec.Config = cloned
	rec.UpdatedAt = m.opts.Now().UTC()
	if err := m.store.Put(rec); err != nil {
		return Record{}, err
	}
	m.emit(eventbus.TopicPluginConfigUpdated, "", "", map[string]any{
		"id":       id,
		"pluginId": id,
		"config":   cloneMap(cloned),
	})
	return rec.Clone(), nil
}

// OpenAsset opens a plugin frontend asset strictly confined inside
// {installDir}/frontend/ via EvalSymlinks and filepath.Rel checks.
func (m *Manager) OpenAsset(id, relPath string) (*os.File, string, error) {
	rec, ok := m.store.Get(id)
	if !ok {
		return nil, "", fmt.Errorf("%w: plugin %q", ErrNotFound, id)
	}
	if rec.InstallDir == "" {
		return nil, "", fmt.Errorf("%w: plugin %q has no install dir", ErrNotFound, id)
	}
	sub, err := cleanAssetSubpath(relPath)
	if err != nil {
		return nil, "", err
	}

	frontendRoot := filepath.Join(rec.InstallDir, "frontend")
	realRoot, err := filepath.EvalSymlinks(frontendRoot)
	if err != nil {
		return nil, "", fmt.Errorf("%w: frontend assets unavailable", ErrNotFound)
	}
	target := filepath.Join(realRoot, filepath.FromSlash(sub))
	realTarget, err := filepath.EvalSymlinks(target)
	if err != nil {
		return nil, "", fmt.Errorf("%w: asset %q", ErrNotFound, relPath)
	}
	rel, err := filepath.Rel(realRoot, realTarget)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return nil, "", fmt.Errorf("%w: asset %q escapes frontend directory", ErrPermissionDenied, relPath)
	}
	fi, err := os.Stat(realTarget)
	if err != nil || !fi.Mode().IsRegular() {
		return nil, "", fmt.Errorf("%w: asset %q", ErrNotFound, relPath)
	}
	f, err := os.Open(realTarget)
	if err != nil {
		return nil, "", err
	}
	return f, assetContentType(realTarget), nil
}

// CallRPC invokes a custom RPC method on an active plugin worker.
func (m *Manager) CallRPC(ctx context.Context, id, method string, params json.RawMessage) (json.RawMessage, error) {
	rec, ok := m.store.Get(id)
	if !ok {
		return nil, fmt.Errorf("%w: plugin %q", ErrNotFound, id)
	}
	if !rec.Manifest.HasPermission(PermRPCHandle) {
		return nil, fmt.Errorf("%w: plugin %q lacks %q permission", ErrPermissionDenied, id, PermRPCHandle)
	}
	if strings.TrimSpace(method) == "" {
		return nil, fmt.Errorf("%w: rpc method is required", ErrManifestInvalid)
	}
	w := m.worker(id)
	if w == nil || rec.Status != StatusActive {
		return nil, fmt.Errorf("%w: plugin %q backend is not active", ErrWorkerFailed, id)
	}
	return w.CallRPC(ctx, method, params)
}

// EmitPluginEvent validates permissions and topic namespace ("ext.<id>.*") and
// publishes an event onto the bus on behalf of plugin id.
func (m *Manager) EmitPluginEvent(id string, env eventbus.Envelope) (eventbus.Envelope, error) {
	rec, ok := m.store.Get(id)
	if !ok {
		return eventbus.Envelope{}, fmt.Errorf("%w: plugin %q", ErrNotFound, id)
	}
	if !rec.Enabled || rec.Status != StatusActive {
		return eventbus.Envelope{}, fmt.Errorf("%w: plugin %q is not active", ErrWorkerFailed, id)
	}
	return m.publishValidatedPluginEvent(rec.Manifest, env)
}

func (m *Manager) handleWorkerEmit(pluginID string, env eventbus.Envelope) error {
	rec, ok := m.store.Get(pluginID)
	if !ok {
		return fmt.Errorf("%w: plugin %q", ErrNotFound, pluginID)
	}
	_, err := m.publishValidatedPluginEvent(rec.Manifest, env)
	return err
}

func (m *Manager) publishValidatedPluginEvent(manifest Manifest, env eventbus.Envelope) (eventbus.Envelope, error) {
	if !manifest.HasPermission(PermEventsEmit) {
		return eventbus.Envelope{}, fmt.Errorf("%w: plugin %q lacks %q permission", ErrPermissionDenied, manifest.ID, PermEventsEmit)
	}
	if !eventbus.ValidPluginTopic(manifest.ID, env.Type) {
		return eventbus.Envelope{}, fmt.Errorf("%w: invalid plugin topic %q", ErrPermissionDenied, env.Type)
	}
	if m.opts.Bus == nil {
		return env, nil
	}
	env.Source = "plugin:" + manifest.ID
	return m.opts.Bus.Publish(env), nil
}
