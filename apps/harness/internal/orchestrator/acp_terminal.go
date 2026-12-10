package orchestrator

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/acp"
	"github.com/ndolinschi/Octo/apps/harness/internal/changes"
	"github.com/ndolinschi/Octo/apps/harness/internal/childenv"
	"github.com/ndolinschi/Octo/apps/harness/internal/middleware"
	"github.com/ndolinschi/Octo/apps/harness/internal/modes"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
)

// TerminalCreate implements acp.TerminalHandler with FULL beforeToolCall
// (abort, arg mutation, short-circuit), mode/mod policy, and approval checks.
func (s *acpSession) TerminalCreate(ctx context.Context, req acp.TerminalCreateParams) (string, error) {
	s.mu.Lock()
	s.active = true
	s.touch()
	s.mu.Unlock()

	if strings.TrimSpace(req.Command) == "" {
		return "", errors.New("terminal/create: command is required")
	}
	cwd, folderLabel, err := s.resolveTerminalCwd(req.Cwd)
	if err != nil {
		return "", err
	}
	fullCmd := formatTerminalCommand(req.Command, req.Args)
	inJSON, _ := json.Marshal(map[string]any{
		"command": req.Command,
		"args":    req.Args,
		"cwd":     cwd,
		"folder":  folderLabel,
	})
	ident := middleware.ToolIdentity{
		AgentID:  s.agentID,
		ToolKind: middleware.ToolKindExec,
		Command:  fullCmd,
		RawName:  "terminal/create",
	}

	inv := s.rt.toolInvoker(s.agentID)
	callReq := middleware.ToolCallRequest{
		ToolUseID:   projectstore.NewID("trm"),
		Source:      "acp_terminal",
		Enforcement: middleware.EnforcementFull,
		Identity:    ident,
		Input:       inJSON,
	}
	before, err := inv.checkBefore(ctx, callReq)
	if err != nil {
		return "", err
	}
	if before.aborted {
		return "", errors.New(before.abortReason)
	}

	limit := defaultACPTerminalLimit
	if req.OutputByteLimit != nil && *req.OutputByteLimit > 0 && *req.OutputByteLimit < limit {
		limit = *req.OutputByteLimit
	}

	if before.shortCircuit && before.shortResult != nil {
		tid := projectstore.NewID("term")
		code := 0
		if before.shortResult.IsError {
			code = 1
		}
		term := &acpTerminal{
			id:         tid,
			startedAt:  time.Now(),
			inputJSON:  before.mutatedInput,
			identity:   before.identity,
			done:       make(chan struct{}),
			byteLimit:  limit,
			shortCirc:  true,
			shortOut:   before.shortResult.Output,
			shortIsErr: before.shortResult.IsError,
			exitStatus: &acp.TerminalExitStatus{ExitCode: &code},
		}
		close(term.done)
		s.storeTerminal(term)
		return tid, nil
	}

	// Apply any mutated command/args/cwd from beforeToolCall and re-confine cwd.
	cmdName, cmdArgs := req.Command, req.Args
	if len(before.mutatedInput) > 0 && !bytes.Equal(before.mutatedInput, inJSON) {
		var mutated struct {
			Command string   `json:"command"`
			Args    []string `json:"args"`
			Cwd     string   `json:"cwd"`
		}
		if json.Unmarshal(before.mutatedInput, &mutated) == nil {
			if strings.TrimSpace(mutated.Command) != "" {
				cmdName = mutated.Command
			}
			if mutated.Args != nil {
				cmdArgs = mutated.Args
			}
			if strings.TrimSpace(mutated.Cwd) != "" {
				ncwd, nlabel, cerr := s.resolveTerminalCwd(mutated.Cwd)
				if cerr != nil {
					return "", cerr
				}
				cwd, folderLabel = ncwd, nlabel
			}
		}
		fullCmd = formatTerminalCommand(cmdName, cmdArgs)
		before.identity.Command = fullCmd
	}

	if s.rt.readOnlyMode() && before.modDecision != modes.DecisionAllow {
		if !s.rt.readOnlyCommand(fullCmd) {
			return "", errors.New(s.rt.modeRefusal("running this terminal command"))
		}
	}
	if before.modDecision != modes.DecisionAllow {
		approveCtx := withModDecision(ctx, before.modDecision)
		if ok, note := s.rt.approveCommand(approveCtx, s.agentID, s.label, folderLabel, fullCmd); !ok {
			return "", errors.New(denied(note))
		}
	}

	s.rt.noteCommand(fullCmd)
	cmd := exec.Command(cmdName, cmdArgs...)
	cmd.Dir = cwd
	extraEnv := make(map[string]string, len(req.Env))
	for _, kv := range req.Env {
		if kv.Name != "" {
			extraEnv[kv.Name] = kv.Value
		}
	}
	cmd.Env = childenv.Build(os.Environ(), extraEnv)
	setTerminalProcessGroup(cmd)

	tid := projectstore.NewID("term")
	term := &acpTerminal{
		id:        tid,
		cmd:       cmd,
		startedAt: time.Now(),
		inputJSON: before.mutatedInput,
		identity:  before.identity,
		done:      make(chan struct{}),
		byteLimit: limit,
	}
	cmd.Stdout = term
	cmd.Stderr = term
	term.endSpan = s.rt.trackSpan(ctx, s.agentID, tid, changes.SourceBash)

	if err := cmd.Start(); err != nil {
		term.endSpan()
		return "", fmt.Errorf("terminal/create: start %q: %w", cmdName, err)
	}
	term.pid = cmd.Process.Pid
	if s.rt.o.opts.Children != nil {
		s.rt.o.opts.Children.Add(term.pid, "acp-terminal", tid)
	}
	s.storeTerminal(term)

	go func() {
		waitErr := cmd.Wait()
		if s.rt.o.opts.Children != nil {
			s.rt.o.opts.Children.Remove(term.pid)
		}
		code := 0
		if waitErr != nil {
			var ee *exec.ExitError
			if errors.As(waitErr, &ee) {
				code = ee.ExitCode()
			} else {
				code = 1
			}
		}
		term.mu.Lock()
		term.exitStatus = &acp.TerminalExitStatus{ExitCode: &code}
		term.mu.Unlock()
		if term.endSpan != nil {
			term.endSpan()
		}
		close(term.done)
	}()

	return tid, nil
}
