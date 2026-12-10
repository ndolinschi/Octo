package orchestrator

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"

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
