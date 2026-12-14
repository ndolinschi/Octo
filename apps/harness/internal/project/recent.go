package project

import (
	"context"
	"os"
)

// RecentFolders lists the folder paths of existing projects, most recently
// updated project first, without repeats and without folders that no longer
// exist, at most max.
func (s *Service) RecentFolders(ctx context.Context, max int) ([]string, error) {
	list, err := s.List(ctx)
	if err != nil {
		return nil, err
	}
	var out []string
	seen := map[string]bool{}
	for _, sum := range list {
		db, err := s.store.Get(ctx, sum.ID)
		if err != nil {
			continue
		}
		folders, err := db.Folders(ctx)
		if err != nil {
			continue
		}
		for _, f := range folders {
			if seen[f.Path] {
				continue
			}
			seen[f.Path] = true
			if st, err := os.Stat(f.Path); err != nil || !st.IsDir() {
				continue
			}
			if out = append(out, f.Path); len(out) >= max {
				return out, nil
			}
		}
	}
	return out, nil
}
