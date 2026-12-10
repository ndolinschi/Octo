package orchestrator

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"

	"github.com/ndolinschi/Octo/apps/harness/internal/acp"
	"github.com/ndolinschi/Octo/apps/harness/internal/approval"
	"github.com/ndolinschi/Octo/apps/harness/internal/changes"
	"github.com/ndolinschi/Octo/apps/harness/internal/events"
	"github.com/ndolinschi/Octo/apps/harness/internal/files"
	"github.com/ndolinschi/Octo/apps/harness/internal/middleware"
	"github.com/ndolinschi/Octo/apps/harness/internal/modes"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
	"github.com/ndolinschi/Octo/apps/harness/internal/tools/local"
)

// ReadTextFile serves fs/read_text_file confined to the project's folders,
// applying FULL beforeToolCall/afterToolCall hooks and secret redaction.
func (s *acpSession) ReadTextFile(ctx context.Context, req acp.ReadTextFileParams) (string, error) {
	s.mu.Lock()
	s.touch()
	s.mu.Unlock()
	root, label, rel, err := s.rt.locate(req.Path)
	if err != nil {
		s.deny(req.Path, err)
		return "", err
	}
	inMap := map[string]any{"folder": label, "path": rel}
	if req.Line != nil {
		inMap["line"] = *req.Line
	}
	if req.Limit != nil {
		inMap["limit"] = *req.Limit
	}
	inJSON, _ := json.Marshal(inMap)
	ident := middleware.ToolIdentity{
		AgentID:  s.agentID,
		ToolKind: middleware.ToolKindRead,
		Path:     rel,
		RawName:  "fs/read_text_file",
	}
	outcome, err := s.rt.toolInvoker(s.agentID).Invoke(ctx, middleware.ToolCallRequest{
		Source:      "acp_fs",
		Enforcement: middleware.EnforcementFull,
		Identity:    ident,
		Input:       inJSON,
	}, func(_ context.Context, mutatedIn json.RawMessage) (string, bool, error) {
		rRoot, rLabel, rRel := root, label, rel
		line, limit := req.Line, req.Limit
		if len(mutatedIn) > 0 {
			var mut struct {
				Path  string `json:"path"`
				Line  *int   `json:"line"`
				Limit *int   `json:"limit"`
			}
			if json.Unmarshal(mutatedIn, &mut) == nil {
				if mut.Path != "" && mut.Path != rel {
					cand := mut.Path
					if !filepath.IsAbs(cand) {
						cand = filepath.Join(root, filepath.FromSlash(cand))
					}
					nr, nl, nrel, lerr := s.rt.locate(cand)
					if lerr != nil {
						s.deny(cand, lerr)
						return "", false, lerr
					}
					rRoot, rLabel, rRel = nr, nl, nrel
				}
				if mut.Line != nil {
					line = mut.Line
				}
				if mut.Limit != nil {
					limit = mut.Limit
				}
			}
		}
		content, _, rerr := files.Read(rRoot, rRel)
		if rerr != nil {
			return "", false, fmt.Errorf("read %s/%s: %w", rLabel, rRel, rerr)
		}
		return sliceLines(content, line, limit), false, nil
	})
	if err != nil {
		return "", err
	}
	if outcome.Aborted {
		return "", errors.New(outcome.AbortReason)
	}
	if outcome.IsError {
		return "", errors.New(outcome.Output)
	}
	return outcome.Output, nil
}

// WriteTextFile serves fs/write_text_file: confined, atomic, missing parent
// directories created, FULL beforeToolCall/afterToolCall hooks, and announced
// as file.changed.
func (s *acpSession) WriteTextFile(ctx context.Context, req acp.WriteTextFileParams) error {
	s.mu.Lock()
	s.touch()
	s.mu.Unlock()
	root, label, rel, err := s.rt.locate(req.Path)
	if err != nil {
		s.deny(req.Path, err)
		return err
	}
	abs, err := local.ResolveWritable(root, rel)
	if err != nil {
		s.deny(req.Path, err)
		if errors.Is(err, local.ErrGitPath) {
			return err
		}
		return fmt.Errorf("path %q is outside the project folders: %w", req.Path, err)
	}

	inputJSON, _ := json.Marshal(map[string]any{"folder": label, "path": rel, "content": req.Content})
	ident := middleware.ToolIdentity{
		AgentID:  s.agentID,
		ToolKind: middleware.ToolKindWrite,
		Path:     rel,
		RawName:  "fs/write_text_file",
	}
	outcome, err := s.rt.toolInvoker(s.agentID).Invoke(ctx, middleware.ToolCallRequest{
		Source:      "acp_fs",
		Enforcement: middleware.EnforcementFull,
		Identity:    ident,
		Input:       inputJSON,
	}, func(execCtx context.Context, mutatedIn json.RawMessage) (string, bool, error) {
		wRoot, wLabel, wRel, wAbs := root, label, rel, abs
		content := req.Content
		if len(mutatedIn) > 0 {
			var mut struct {
				Path    string  `json:"path"`
				Content *string `json:"content"`
			}
			if json.Unmarshal(mutatedIn, &mut) == nil {
				if mut.Path != "" && mut.Path != rel {
					cand := mut.Path
					if !filepath.IsAbs(cand) {
						cand = filepath.Join(root, filepath.FromSlash(cand))
					}
					nr, nl, nrel, lerr := s.rt.locate(cand)
					if lerr != nil {
						s.deny(cand, lerr)
						return "", false, lerr
					}
					nabs, werr := local.ResolveWritable(nr, nrel)
					if werr != nil {
						s.deny(cand, werr)
						if errors.Is(werr, local.ErrGitPath) {
							return "", false, werr
						}
						return "", false, fmt.Errorf("path %q is outside the project folders: %w", cand, werr)
					}
					wRoot, wLabel, wRel, wAbs = nr, nl, nrel, nabs
				}
				if mut.Content != nil {
					content = *mut.Content
				}
			}
		}
		modDec := modDecisionFromContext(execCtx)
		if s.rt.readOnlyMode() && modDec != modes.DecisionAllow {
			return "", false, errors.New(s.rt.modeRefusal("writing files"))
		}
		if modDec != modes.DecisionAllow && !s.consumePreapproval(wAbs) {
			if ok, note := s.rt.approveWrite(execCtx, s.agentID, s.label, approval.ToolWriteFile, wLabel, wAbs, wRel, content); !ok {
				return "", false, errors.New(denied(note))
			}
		}
		if err := os.MkdirAll(filepath.Dir(wAbs), 0o755); err != nil {
			return "", false, fmt.Errorf("create parent directory: %w", err)
		}
		t := s.rt.tracker()
		before := t.PreWrite(wAbs)
		if _, err := files.Write(wRoot, wRel, content, nil); err != nil {
			return "", false, fmt.Errorf("write %s/%s: %w", wLabel, wRel, err)
		}
		scope := s.rt.scope(s.agentID, "", changes.SourceACPFS)
		if _, recorded := t.PostWrite(execCtx, scope, changes.Folder{Label: wLabel, Path: wRoot}, wRel, before); !recorded {
			fields := map[string]any{"folder": wLabel, "path": wRel, "source": events.SourceAgent}
			if s.rt.workspaceID != "" && s.rt.workspaceID != projectstore.SharedWorkspace {
				fields["workspace_id"] = s.rt.workspaceID
			}
			s.rt.publish(events.FileChanged, fields)
		}
		return "ok", false, nil
	})
	if err != nil {
		return err
	}
	if outcome.Aborted {
		return errors.New(outcome.AbortReason)
	}
	if outcome.IsError {
		return errors.New(outcome.Output)
	}
	return nil
}

func (s *acpSession) deny(path string, err error) {
	slog.Warn("acp file request refused", "agent_id", s.agentID, "agent", s.label, "path", path, "err", err)
}

// locate maps an absolute path onto one of the project's folders, returning
// the folder root, its label and the slash path relative to it. Symlink escape
// is rejected later by internal/files.
func (rt *runtime) locate(abs string) (root, label, rel string, err error) {
	if !filepath.IsAbs(abs) {
		return "", "", "", fmt.Errorf("path %q must be absolute", abs)
	}
	clean := filepath.Clean(abs)
	for _, f := range rt.folders {
		for _, base := range folderBases(f.Path) {
			r, relErr := filepath.Rel(base, clean)
			if relErr != nil || r == ".." || strings.HasPrefix(r, ".."+string(filepath.Separator)) {
				continue
			}
			if r == "." {
				return "", "", "", fmt.Errorf("path %q is a folder root, not a file", abs)
			}
			return f.Path, f.Label, filepath.ToSlash(r), nil
		}
	}
	return "", "", "", fmt.Errorf("path %q is outside the project folders", abs)
}

// folderBases lists a folder path and its symlink-resolved form.
func folderBases(path string) []string {
	bases := []string{filepath.Clean(path)}
	if real, err := filepath.EvalSymlinks(path); err == nil && real != bases[0] {
		bases = append(bases, real)
	}
	return bases
}

// sliceLines applies ACP's 1-based line and limit to content.
func sliceLines(content string, line, limit *int) string {
	if line == nil && limit == nil {
		return content
	}
	lines := strings.SplitAfter(content, "\n")
	if n := len(lines); n > 0 && lines[n-1] == "" {
		lines = lines[:n-1]
	}
	start := 0
	if line != nil && *line > 1 {
		start = *line - 1
	}
	if start >= len(lines) {
		return ""
	}
	end := len(lines)
	if limit != nil && *limit >= 0 && start+*limit < end {
		end = start + *limit
	}
	return strings.Join(lines[start:end], "")
}
