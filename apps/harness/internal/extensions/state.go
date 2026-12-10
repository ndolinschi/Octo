package extensions

import (
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"
)

// Status describes a plugin's lifecycle state.
type Status string

const (
	StatusInstalled Status = "installed"
	StatusActive    Status = "active"
	StatusDisabled  Status = "disabled"
	StatusError     Status = "error"
)

// Record is the persisted and API-visible metadata for an installed plugin.
type Record struct {
	ID               string          `json:"id"`
	Name             string          `json:"name"`
	Version          string          `json:"version"`
	APIVersion       string          `json:"apiVersion"`
	Description      string          `json:"description,omitempty"`
	Author           string          `json:"author,omitempty"`
	Status           Status          `json:"status"`
	Enabled          bool            `json:"enabled"`
	Permissions      []string        `json:"permissions"`
	Manifest         Manifest        `json:"manifest"`
	Config           map[string]any  `json:"config"`
	ConfigSchema     json.RawMessage `json:"configSchema,omitempty"`
	InstalledAt      time.Time       `json:"installedAt"`
	UpdatedAt        time.Time       `json:"updatedAt"`
	LastError        string          `json:"lastError,omitempty"`
	ValidationErrors []string        `json:"validationErrors,omitempty"`
	InstallDir       string          `json:"-"`
}

// Clone returns a deep-enough copy with non-nil slices and maps.
func (r Record) Clone() Record {
	cp := r
	if r.Permissions == nil {
		cp.Permissions = []string{}
	} else {
		cp.Permissions = slices.Clone(r.Permissions)
	}
	cp.Manifest = cloneManifest(r.Manifest)
	cp.Config = cloneMap(r.Config)
	if len(r.ConfigSchema) > 0 {
		cp.ConfigSchema = slices.Clone(r.ConfigSchema)
	}
	if len(r.ValidationErrors) > 0 {
		cp.ValidationErrors = slices.Clone(r.ValidationErrors)
	}
	return cp
}

type persistedRecord struct {
	Record
	InstallDir string `json:"installDir,omitempty"`
}

type persistedState struct {
	Version int               `json:"version"`
	Plugins []persistedRecord `json:"plugins"`
}

// StateStore persists installed extension metadata at
// {dataDir}/plugins/.extensions-state.json and creates plugin data dirs at
// {dataDir}/plugins-data/{id}/.
type StateStore struct {
	dataDir   string
	statePath string

	mu      sync.Mutex
	records map[string]Record
}

// OpenStateStore loads or initializes extension state under dataDir.
func OpenStateStore(dataDir string) (*StateStore, error) {
	if dataDir == "" {
		return nil, fmt.Errorf("extensions: dataDir is required")
	}
	s := &StateStore{
		dataDir:   dataDir,
		statePath: filepath.Join(dataDir, "plugins", ".extensions-state.json"),
		records:   make(map[string]Record),
	}
	raw, err := os.ReadFile(s.statePath)
	if os.IsNotExist(err) {
		return s, nil
	}
	if err != nil {
		return nil, fmt.Errorf("extensions: read state: %w", err)
	}
	if len(raw) == 0 {
		return s, nil
	}
	var st persistedState
	if err := json.Unmarshal(raw, &st); err != nil {
		return nil, fmt.Errorf("extensions: parse state: %w", err)
	}
	for _, pr := range st.Plugins {
		rec := pr.Record
		if pr.InstallDir != "" {
			rec.InstallDir = pr.InstallDir
		} else if rec.ID != "" && rec.Version != "" {
			rec.InstallDir = filepath.Join(dataDir, "plugins", rec.ID, rec.Version)
		}
		if rec.ID != "" {
			s.records[rec.ID] = rec.Clone()
		}
	}
	return s, nil
}

// List returns all installed records sorted by ID.
func (s *StateStore) List() []Record {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]Record, 0, len(s.records))
	for _, r := range s.records {
		out = append(out, r.Clone())
	}
	slices.SortFunc(out, func(a, b Record) int {
		if a.ID < b.ID {
			return -1
		}
		if a.ID > b.ID {
			return 1
		}
		return 0
	})
	return out
}

// Get returns a cloned record by plugin ID.
func (s *StateStore) Get(id string) (Record, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	r, ok := s.records[id]
	if !ok {
		return Record{}, false
	}
	return r.Clone(), true
}

// Put inserts or replaces a record and persists state atomically.
func (s *StateStore) Put(rec Record) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	prev, hadPrev := s.records[rec.ID]
	s.records[rec.ID] = rec.Clone()
	if err := s.saveLocked(); err != nil {
		if hadPrev {
			s.records[rec.ID] = prev
		} else {
			delete(s.records, rec.ID)
		}
		return err
	}
	return nil
}

// Delete removes a record by ID and persists state atomically.
func (s *StateStore) Delete(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	prev, ok := s.records[id]
	if !ok {
		return ErrNotFound
	}
	delete(s.records, id)
	if err := s.saveLocked(); err != nil {
		s.records[id] = prev
		return err
	}
	return nil
}

// EnsureDataDir ensures {dataDir}/plugins-data/{id} exists with mode 0700.
func (s *StateStore) EnsureDataDir(id string) (string, error) {
	dir := filepath.Join(s.dataDir, "plugins-data", id)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		return "", err
	}
	return dir, nil
}

func (s *StateStore) saveLocked() error {
	dir := filepath.Dir(s.statePath)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	list := make([]persistedRecord, 0, len(s.records))
	for _, r := range s.records {
		c := r.Clone()
		list = append(list, persistedRecord{Record: c, InstallDir: c.InstallDir})
	}
	slices.SortFunc(list, func(a, b persistedRecord) int {
		if a.ID < b.ID {
			return -1
		}
		if a.ID > b.ID {
			return 1
		}
		return 0
	})
	raw, err := json.MarshalIndent(persistedState{Version: 1, Plugins: list}, "", "  ")
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".extensions-state-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := func() { _ = os.Remove(tmpName) }
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		cleanup()
		return err
	}
	if _, err := tmp.Write(raw); err != nil {
		_ = tmp.Close()
		cleanup()
		return err
	}
	if err := tmp.Close(); err != nil {
		cleanup()
		return err
	}
	if err := os.Rename(tmpName, s.statePath); err != nil {
		cleanup()
		return err
	}
	return nil
}

func cloneManifest(m Manifest) Manifest {
	cp := m
	cp.Permissions = slices.Clone(m.Permissions)
	cp.SubscribedEvents = slices.Clone(m.SubscribedEvents)
	cp.MiddlewareHooks = slices.Clone(m.MiddlewareHooks)
	cp.Modes = cloneModeSpecs(m.Modes)
	cp.Tools = cloneToolSpecs(m.Tools)
	if m.Backend != nil {
		b := *m.Backend
		b.Args = slices.Clone(m.Backend.Args)
		b.Defaults = cloneMap(m.Backend.Defaults)
		cp.Backend = &b
	}
	if m.Frontend != nil {
		f := *m.Frontend
		f.Styles = slices.Clone(m.Frontend.Styles)
		f.Slots = slices.Clone(m.Frontend.Slots)
		f.Panels = slices.Clone(m.Frontend.Panels)
		cp.Frontend = &f
	}
	cp.EnsureNonNilSlices()
	return cp
}

func cloneMap(in map[string]any) map[string]any {
	if len(in) == 0 {
		return map[string]any{}
	}
	raw, err := json.Marshal(in)
	if err != nil {
		return maps.Clone(in)
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return maps.Clone(in)
	}
	return out
}
