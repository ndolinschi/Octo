package extensions

import (
	"context"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"

	"github.com/ndolinschi/Octo/apps/harness/internal/eventbus"
)

// InstallZip validates, unpacks, and registers a .zip plugin archive.
func (m *Manager) InstallZip(ctx context.Context, zipBytes []byte, enable bool) (Record, error) {
	stagingBase := filepath.Join(m.opts.DataDir, "plugins", ".staging")
	if err := os.MkdirAll(stagingBase, 0o700); err != nil {
		return Record{}, err
	}
	stagingDir, err := os.MkdirTemp(stagingBase, "ext-*")
	if err != nil {
		return Record{}, err
	}
	defer func() { _ = os.RemoveAll(stagingDir) }()

	res, err := ExtractZip(zipBytes, stagingDir)
	if err != nil {
		return Record{}, err
	}
	if err := CheckLegacyConflict(m.opts.DataDir, res.Manifest.ID); err != nil {
		return Record{}, err
	}

	unlock := m.lockOp(res.Manifest.ID)
	defer unlock()

	if m.isClosed() {
		return Record{}, fmt.Errorf("%w: manager closed", ErrWorkerFailed)
	}

	prev, hasPrev := m.store.Get(res.Manifest.ID)
	if hasPrev {
		m.stopPlugin(ctx, res.Manifest.ID)
	}

	installDir := filepath.Join(m.opts.DataDir, "plugins", res.Manifest.ID, res.Manifest.Version)
	if err := os.MkdirAll(filepath.Dir(installDir), 0o700); err != nil {
		return Record{}, err
	}
	_ = os.RemoveAll(installDir)
	if err := os.Rename(stagingDir, installDir); err != nil {
		return Record{}, err
	}
	if hasPrev && prev.InstallDir != "" && prev.InstallDir != installDir {
		_ = os.RemoveAll(prev.InstallDir)
	}
	if _, err := m.store.EnsureDataDir(res.Manifest.ID); err != nil {
		return Record{}, err
	}

	cfg := mergeInitialConfig(res.Manifest, prev.Config, hasPrev)
	now := m.opts.Now().UTC()
	installedAt := now
	if hasPrev && !prev.InstalledAt.IsZero() {
		installedAt = prev.InstalledAt
	}
	rec := Record{
		ID:           res.Manifest.ID,
		Name:         res.Manifest.Name,
		Version:      res.Manifest.Version,
		APIVersion:   res.Manifest.APIVersion,
		Description:  res.Manifest.Description,
		Author:       res.Manifest.Author,
		Status:       StatusInstalled,
		Enabled:      false,
		Permissions:  slices.Clone(res.Manifest.Permissions),
		Manifest:     res.Manifest,
		Config:       cfg,
		ConfigSchema: slices.Clone(res.ConfigSchema),
		InstalledAt:  installedAt,
		UpdatedAt:    now,
		InstallDir:   installDir,
	}
	if err := m.store.Put(rec); err != nil {
		return Record{}, err
	}
	m.emitLifecycle(eventbus.TopicPluginInstalled, rec)

	if enable {
		return m.enableLocked(ctx, rec.ID)
	}
	return rec.Clone(), nil
}

func mergeInitialConfig(m Manifest, prevCfg map[string]any, hasPrev bool) map[string]any {
	out := map[string]any{}
	if m.Backend != nil {
		maps.Copy(out, cloneMap(m.Backend.Defaults))
	}
	if hasPrev {
		maps.Copy(out, cloneMap(prevCfg))
	}
	return out
}
