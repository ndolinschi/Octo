package modes

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"
)

type persistedMods struct {
	Version int        `json:"version"`
	Mods    []LocalMod `json:"mods"`
}

// Store persists user-created local Mods atomically in {dataDir}/mods.json.
type Store struct {
	path string
	now  func() time.Time

	mu   sync.RWMutex
	mods map[string]LocalMod
}

// OpenStore opens or initializes {dataDir}/mods.json.
func OpenStore(dataDir string) (*Store, error) {
	if dataDir == "" {
		return nil, fmt.Errorf("modes: dataDir is required")
	}
	s := &Store{
		path: filepath.Join(dataDir, "mods.json"),
		now:  time.Now,
		mods: make(map[string]LocalMod),
	}
	raw, err := os.ReadFile(s.path)
	if os.IsNotExist(err) {
		return s, nil
	}
	if err != nil {
		return nil, fmt.Errorf("modes: read store: %w", err)
	}
	if len(raw) == 0 {
		return s, nil
	}
	var st persistedMods
	if err := json.Unmarshal(raw, &st); err != nil {
		return nil, fmt.Errorf("modes: parse store: %w", err)
	}
	for _, m := range st.Mods {
		if m.ID != "" {
			s.mods[m.ID] = cloneLocalMod(m)
		}
	}
	return s, nil
}

// List returns all local mods sorted by ID.
func (s *Store) List() []LocalMod {
	if s == nil {
		return []LocalMod{}
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]LocalMod, 0, len(s.mods))
	for _, m := range s.mods {
		out = append(out, cloneLocalMod(m))
	}
	slices.SortFunc(out, func(a, b LocalMod) int {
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

// Get returns a local mod by ID.
func (s *Store) Get(id string) (LocalMod, error) {
	if s == nil {
		return LocalMod{}, ErrNotFound
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	m, ok := s.mods[id]
	if !ok {
		return LocalMod{}, fmt.Errorf("%w: %q", ErrNotFound, id)
	}
	return cloneLocalMod(m), nil
}

// Create validates and stores a new local mod.
func (s *Store) Create(spec ModeSpec) (LocalMod, error) {
	if err := ValidateSpec(spec); err != nil {
		return LocalMod{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, exists := s.mods[spec.ID]; exists {
		return LocalMod{}, fmt.Errorf("%w: %q", ErrConflict, spec.ID)
	}
	now := s.now().UTC()
	rec := LocalMod{
		ModeSpec:  spec.Clone(),
		CreatedAt: now,
		UpdatedAt: now,
	}
	s.mods[rec.ID] = rec
	if err := s.saveLocked(); err != nil {
		delete(s.mods, rec.ID)
		return LocalMod{}, err
	}
	return cloneLocalMod(rec), nil
}

// Update validates and replaces an existing local mod.
func (s *Store) Update(id string, spec ModeSpec) (LocalMod, error) {
	if spec.ID == "" {
		spec.ID = id
	}
	if spec.ID != id {
		return LocalMod{}, fmt.Errorf("%w: mod id %q cannot be changed to %q", ErrInvalid, id, spec.ID)
	}
	if err := ValidateSpec(spec); err != nil {
		return LocalMod{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	prev, ok := s.mods[id]
	if !ok {
		return LocalMod{}, fmt.Errorf("%w: %q", ErrNotFound, id)
	}
	rec := LocalMod{
		ModeSpec:  spec.Clone(),
		CreatedAt: prev.CreatedAt,
		UpdatedAt: s.now().UTC(),
	}
	s.mods[id] = rec
	if err := s.saveLocked(); err != nil {
		s.mods[id] = prev
		return LocalMod{}, err
	}
	return cloneLocalMod(rec), nil
}

// Delete removes a local mod by ID.
func (s *Store) Delete(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	prev, ok := s.mods[id]
	if !ok {
		return fmt.Errorf("%w: %q", ErrNotFound, id)
	}
	delete(s.mods, id)
	if err := s.saveLocked(); err != nil {
		s.mods[id] = prev
		return err
	}
	return nil
}

func (s *Store) saveLocked() error {
	dir := filepath.Dir(s.path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	list := make([]LocalMod, 0, len(s.mods))
	for _, m := range s.mods {
		list = append(list, cloneLocalMod(m))
	}
	slices.SortFunc(list, func(a, b LocalMod) int {
		if a.ID < b.ID {
			return -1
		}
		if a.ID > b.ID {
			return 1
		}
		return 0
	})
	raw, err := json.MarshalIndent(persistedMods{Version: 1, Mods: list}, "", "  ")
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".mods-*.tmp")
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
	if err := os.Rename(tmpName, s.path); err != nil {
		cleanup()
		return err
	}
	return nil
}

func cloneLocalMod(m LocalMod) LocalMod {
	m.ModeSpec = m.ModeSpec.Clone()
	return m
}
