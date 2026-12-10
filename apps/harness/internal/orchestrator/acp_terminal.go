package orchestrator

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/acp"
	"github.com/ndolinschi/Octo/apps/harness/internal/changes"
	"github.com/ndolinschi/Octo/apps/harness/internal/childenv"
	"github.com/ndolinschi/Octo/apps/harness/internal/middleware"
	"github.com/ndolinschi/Octo/apps/harness/internal/modes"
	"github.com/ndolinschi/Octo/apps/harness/internal/proctree"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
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
	afterRan    bool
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

// TerminalWaitForExit implements acp.TerminalHandler.
func (s *acpSession) TerminalWaitForExit(ctx context.Context, req acp.TerminalIDParams) (acp.TerminalExitStatus, error) {
	term, err := s.lookupTerminal(req.TerminalID)
	if err != nil {
		return acp.TerminalExitStatus{}, err
	}
	select {
	case <-term.done:
	case <-ctx.Done():
		if term.pid > 0 {
			proctree.KillSession(term.pid, acpTerminalKillGrace)
		}
		return acp.TerminalExitStatus{}, ctx.Err()
	}
	s.ensureTerminalAfterHooks(ctx, term)
	term.mu.Lock()
	defer term.mu.Unlock()
	if term.exitStatus == nil {
		return acp.TerminalExitStatus{}, nil
	}
	return *term.exitStatus, nil
}

// TerminalOutput implements acp.TerminalHandler, applying secret redaction and
// FULL afterToolCall output transforms once the command finishes.
func (s *acpSession) TerminalOutput(ctx context.Context, req acp.TerminalIDParams) (acp.TerminalOutputResult, error) {
	term, err := s.lookupTerminal(req.TerminalID)
	if err != nil {
		return acp.TerminalOutputResult{}, err
	}
	select {
	case <-term.done:
		s.ensureTerminalAfterHooks(ctx, term)
		term.mu.Lock()
		defer term.mu.Unlock()
		var st *acp.TerminalExitStatus
		if term.exitStatus != nil {
			cp := *term.exitStatus
			st = &cp
		}
		return acp.TerminalOutputResult{
			Output:     term.finalOutput,
			Truncated:  term.truncated,
			ExitStatus: st,
		}, nil
	default:
		term.mu.Lock()
		raw := term.buf.String()
		trunc := term.truncated
		term.mu.Unlock()
		return acp.TerminalOutputResult{
			Output:    s.rt.redact(raw),
			Truncated: trunc,
		}, nil
	}
}

// TerminalKill implements acp.TerminalHandler.
func (s *acpSession) TerminalKill(_ context.Context, req acp.TerminalIDParams) error {
	term, err := s.lookupTerminal(req.TerminalID)
	if err != nil {
		return err
	}
	if term.pid > 0 {
		proctree.KillSession(term.pid, acpTerminalKillGrace)
	}
	return nil
}

// TerminalRelease implements acp.TerminalHandler.
func (s *acpSession) TerminalRelease(ctx context.Context, req acp.TerminalIDParams) error {
	s.mu.Lock()
	term := s.terminals[req.TerminalID]
	delete(s.terminals, req.TerminalID)
	s.mu.Unlock()
	if term == nil {
		return nil
	}
	select {
	case <-term.done:
		s.ensureTerminalAfterHooks(ctx, term)
	default:
		if term.pid > 0 {
			proctree.KillSession(term.pid, acpTerminalKillGrace)
		}
	}
	return nil
}

func (s *acpSession) ensureTerminalAfterHooks(ctx context.Context, term *acpTerminal) {
	term.mu.Lock()
	if term.afterRan {
		term.mu.Unlock()
		return
	}
	var rawOut string
	isErr := false
	if term.shortCirc {
		rawOut = term.shortOut
		isErr = term.shortIsErr
	} else {
		rawOut = term.buf.String()
		if term.exitStatus != nil && term.exitStatus.ExitCode != nil && *term.exitStatus.ExitCode != 0 {
			isErr = true
		}
	}
	term.mu.Unlock()

	dur := time.Since(term.startedAt).Milliseconds()
	inv := s.rt.toolInvoker(s.agentID)
	callReq := middleware.ToolCallRequest{
		ToolUseID:   term.id,
		Source:      "acp_terminal",
		Enforcement: middleware.EnforcementFull,
		Identity:    term.identity,
		Input:       term.inputJSON,
	}
	finalOut, finalErr := inv.runAfter(ctx, callReq, term.identity, term.inputJSON, rawOut, isErr, dur)

	term.mu.Lock()
	if !term.afterRan {
		term.afterRan = true
		term.finalOutput = finalOut
		term.finalIsErr = finalErr
	}
	term.mu.Unlock()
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
