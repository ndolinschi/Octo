package orchestrator

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/acp"
	"github.com/ndolinschi/Octo/apps/harness/internal/middleware"
	"github.com/ndolinschi/Octo/apps/harness/internal/proctree"
)

const (
	defaultACPTerminalLimit = 256 << 10 // 256 KiB output buffer cap per managed terminal
	acpTerminalKillGrace    = 2 * time.Second
)

type acpTerminal struct {
	id         string
	cmd        *exec.Cmd
	pid        int
	startedAt  time.Time
	inputJSON  json.RawMessage
	identity   middleware.ToolIdentity
	endSpan    func()
	done       chan struct{}
	byteLimit  int
	shortCirc  bool
	shortOut   string
	shortIsErr bool

	mu          sync.Mutex
	buf         bytes.Buffer
	truncated   bool
	exitStatus  *acp.TerminalExitStatus
	afterOnce   sync.Once
	finalOutput string
	finalIsErr  bool
}

func (t *acpTerminal) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	rem := t.byteLimit - t.buf.Len()
	if rem <= 0 {
		t.truncated = true
		return len(p), nil
	}
	if len(p) > rem {
		t.buf.Write(p[:rem])
		t.truncated = true
		return len(p), nil
	}
	t.buf.Write(p)
	return len(p), nil
}

func (s *acpSession) storeTerminal(t *acpTerminal) {
	s.mu.Lock()
	if s.terminals == nil {
		s.terminals = map[string]*acpTerminal{}
	}
	s.terminals[t.id] = t
	s.mu.Unlock()
}

func (s *acpSession) lookupTerminal(id string) (*acpTerminal, error) {
	s.mu.Lock()
	t := s.terminals[id]
	s.mu.Unlock()
	if t == nil {
		return nil, fmt.Errorf("terminal %q not found", id)
	}
	return t, nil
}

func (s *acpSession) closeAllTerminalsLocked() {
	for id, t := range s.terminals {
		delete(s.terminals, id)
		if t.pid > 0 {
			select {
			case <-t.done:
			default:
				proctree.KillSession(t.pid, acpTerminalKillGrace)
			}
		}
	}
}

func (s *acpSession) resolveTerminalCwd(requested string) (absCwd, label string, err error) {
	if len(s.rt.folders) == 0 {
		return "", "", errors.New("terminal/create: project has no folders attached")
	}
	req := strings.TrimSpace(requested)
	if req == "" {
		return s.rt.folders[0].Path, s.rt.folders[0].Label, nil
	}
	if !filepath.IsAbs(req) {
		req = filepath.Join(s.rt.folders[0].Path, filepath.FromSlash(req))
	}
	clean := filepath.Clean(req)
	for _, f := range s.rt.folders {
		for _, base := range folderBases(f.Path) {
			rel, rerr := filepath.Rel(base, clean)
			if rerr == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
				return clean, f.Label, nil
			}
		}
	}
	return "", "", fmt.Errorf("terminal/create: cwd %q is outside project folders", requested)
}

func formatTerminalCommand(cmd string, args []string) string {
	if len(args) == 0 {
		return strings.TrimSpace(cmd)
	}
	return strings.TrimSpace(cmd + " " + strings.Join(args, " "))
}
