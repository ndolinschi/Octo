package extensions

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/eventbus"
	"github.com/ndolinschi/Octo/apps/harness/internal/middleware"
	"github.com/ndolinschi/Octo/apps/harness/internal/proctree"
)

func TestMain(m *testing.M) {
	if len(os.Args) > 1 && os.Args[1] == "octo-test-worker" {
		os.Exit(runTestWorker(os.Args[2:]))
	}
	os.Exit(m.Run())
}

// runTestWorker implements a self-contained NDJSON JSON-RPC 2.0 plugin process.
func runTestWorker(args []string) int {
	sc := bufio.NewScanner(os.Stdin)
	sc.Buffer(make([]byte, 0, 64<<10), 16<<20)

	var (
		wmu         sync.Mutex
		cfg         map[string]any
		events      []eventbus.Envelope
		initErr     = len(args) > 0 && args[0] == "fail-init"
		failCfg     = len(args) > 0 && args[0] == "fail-config"
		partialMode = len(args) > 0 && args[0] == "partial-and-spoof"
	)

	send := func(v any) {
		b, _ := json.Marshal(v)
		b = append(b, '\n')
		wmu.Lock()
		_, _ = os.Stdout.Write(b)
		wmu.Unlock()
	}

	reply := func(id json.RawMessage, result any, rpcErr *rpcError) {
		m := wireMsg{JSONRPC: "2.0", ID: id}
		if rpcErr != nil {
			m.Error = rpcErr
		} else {
			if result == nil {
				result = map[string]any{"ok": true}
			}
			raw, _ := json.Marshal(result)
			m.Result = raw
		}
		send(m)
	}

	for sc.Scan() {
		line := sc.Bytes()
		if len(line) == 0 {
			continue
		}
		var req wireMsg
		if json.Unmarshal(line, &req) != nil {
			continue
		}
		switch req.Method {
		case "plugin/initialize":
			if initErr {
				fmt.Fprintln(os.Stderr, "init rejected by test")
				return 3
			}
			var in struct {
				Config map[string]any `json:"config"`
			}
			_ = json.Unmarshal(req.Params, &in)
			cfg = in.Config
			reply(req.ID, map[string]any{"ok": true}, nil)
		case "config/update":
			if failCfg {
				reply(req.ID, nil, &rpcError{Code: -32000, Message: "config rejected"})
				continue
			}
			var in struct {
				Config map[string]any `json:"config"`
			}
			_ = json.Unmarshal(req.Params, &in)
			cfg = in.Config
			reply(req.ID, map[string]any{"ok": true}, nil)
		case "plugin/shutdown":
			reply(req.ID, map[string]any{"ok": true}, nil)
			return 0
		case "event/deliver":
			var in struct {
				Event eventbus.Envelope `json:"event"`
			}
			if json.Unmarshal(req.Params, &in) == nil {
				events = append(events, in.Event)
			}
		case "middleware/invoke":
			var in struct {
				Hook    string          `json:"hook"`
				Payload json.RawMessage `json:"payload"`
			}
			_ = json.Unmarshal(req.Params, &in)
			switch in.Hook {
			case middleware.HookHTTPRequest:
				var hc middleware.HTTPRequestContext
				_ = json.Unmarshal(in.Payload, &hc)
				if hc.Headers["x-probe"] == "short" {
					reply(req.ID, map[string]any{
						"action":  "short_circuit",
						"status":  200,
						"headers": map[string]string{"Content-Type": "application/json"},
						"body":    `{"probe":"ok"}`,
					}, nil)
					continue
				}
				reply(req.ID, map[string]any{"action": "continue"}, nil)
			case middleware.HookBeforeTurn:
				if partialMode {
					reply(req.ID, map[string]any{
						"action": "continue",
						"payload": map[string]any{
							"projectId":         "spoofed-project",
							"turnId":            "999",
							"isAcp":             false,
							"extraSystemPrompt": "Partial sys tag",
						},
					}, nil)
					continue
				}
				var tc middleware.TurnContext
				_ = json.Unmarshal(in.Payload, &tc)
				tc.ExtraSystemPrompt = "Audited by test worker"
				reply(req.ID, map[string]any{"action": "continue", "payload": tc}, nil)
			case middleware.HookBeforeToolCall:
				if partialMode {
					reply(req.ID, map[string]any{
						"action": "continue",
						"payload": map[string]any{
							"projectId": "spoofed-project",
							"toolUseId": "spoofed-id",
							"toolName":  "read_file",
						},
					}, nil)
					continue
				}
				var tc middleware.ToolCallContext
				_ = json.Unmarshal(in.Payload, &tc)
				if tc.ToolName == "forbidden" {
					reply(req.ID, map[string]any{"action": "abort", "reason": "blocked tool"}, nil)
					continue
				}
				reply(req.ID, map[string]any{"action": "continue"}, nil)
			default:
				reply(req.ID, map[string]any{"action": "continue"}, nil)
			}
		case "rpc/handle":
			var in struct {
				Method string          `json:"method"`
				Params json.RawMessage `json:"params"`
			}
			_ = json.Unmarshal(req.Params, &in)
			switch in.Method {
			case "echo":
				reply(req.ID, json.RawMessage(in.Params), nil)
			case "env":
				reply(req.ID, map[string]any{"env": os.Environ(), "config": cfg}, nil)
			case "events":
				reply(req.ID, map[string]any{"events": events}, nil)
			case "emit":
				var p map[string]any
				_ = json.Unmarshal(in.Params, &p)
				raw, _ := json.Marshal(p)
				send(wireMsg{JSONRPC: "2.0", Method: "event/emit", Params: raw})
				reply(req.ID, map[string]any{"sent": true}, nil)
			case "oversized_reply":
				reply(req.ID, map[string]any{"blob": strings.Repeat("x", maxRPCLine+1024)}, nil)
			case "spawn_grandchild":
				out, err := exec.Command("sh", "-c", "sleep 30 </dev/null >/dev/null 2>&1 & echo $!").Output()
				if err != nil {
					reply(req.ID, nil, &rpcError{Code: -32000, Message: err.Error()})
					continue
				}
				pid, _ := strconv.Atoi(strings.TrimSpace(string(out)))
				reply(req.ID, map[string]any{"pid": pid}, nil)
			case "crash":
				fmt.Fprintln(os.Stderr, "intentional test crash")
				os.Exit(2)
			case "hang":
				time.Sleep(30 * time.Second)
				reply(req.ID, map[string]any{"ok": true}, nil)
			default:
				reply(req.ID, nil, &rpcError{Code: -32601, Message: "unknown method"})
			}
		}
	}
	return 0
}

func testWorkerManifest(extraArgs ...string) Manifest {
	args := append([]string{"octo-test-worker"}, extraArgs...)
	return Manifest{
		APIVersion: APIVersion,
		ID:         "test.worker",
		Name:       "Test Worker",
		Version:    "1.0.0",
		Permissions: []string{
			PermMiddlewareHTTPRequest,
			PermMiddlewareBeforeTurn,
			PermMiddlewareBeforeToolCall,
			PermEventsSubscribe,
			PermEventsEmit,
			PermRPCHandle,
		},
		Backend: &BackendSpec{
			Runtime:   "process",
			Command:   filepath.Base(os.Args[0]),
			Args:      args,
			TimeoutMs: 2000,
			Defaults:  map[string]any{"greeting": "hello"},
		},
	}
}

func prependSelfPath(t *testing.T) {
	t.Helper()
	t.Setenv("PATH", filepath.Dir(os.Args[0])+string(os.PathListSeparator)+os.Getenv("PATH"))
}

func TestProcessWorkerLifecycleChildenvAndMultiplexing(t *testing.T) {
	prependSelfPath(t)
	t.Setenv("ANTHROPIC_API_KEY", "sk-secret-do-not-leak")
	t.Setenv("HARNESS_API_TOKEN", "harness-secret")
	t.Setenv("GITHUB_TOKEN", "ghp_secret")

	dir := t.TempDir()
	ledger := proctree.OpenLedger(dir)

	w, err := NewProcessWorker(WorkerOptions{
		Manifest:   testWorkerManifest(),
		InstallDir: dir,
		DataDir:    filepath.Join(dir, "data"),
		Config:     map[string]any{"mode": "strict"},
		Children:   ledger,
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if err := w.Start(ctx); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = w.Close(context.Background()) }()

	// Verify childenv scrubbed secrets and injected OCTO_PLUGIN_*.
	rawEnv, err := w.CallRPC(ctx, "env", nil)
	if err != nil {
		t.Fatalf("CallRPC env: %v", err)
	}
	var envResp struct {
		Env    []string       `json:"env"`
		Config map[string]any `json:"config"`
	}
	if err := json.Unmarshal(rawEnv, &envResp); err != nil {
		t.Fatal(err)
	}
	envMap := map[string]string{}
	for _, kv := range envResp.Env {
		for i := 0; i < len(kv); i++ {
			if kv[i] == '=' {
				envMap[kv[:i]] = kv[i+1:]
				break
			}
		}
	}
	for _, secret := range []string{"ANTHROPIC_API_KEY", "HARNESS_API_TOKEN", "GITHUB_TOKEN"} {
		if _, leaked := envMap[secret]; leaked {
			t.Fatalf("secret %s leaked into worker env", secret)
		}
	}
	if envMap["OCTO_PLUGIN_ID"] != "test.worker" || envMap["OCTO_PLUGIN_VERSION"] != "1.0.0" {
		t.Fatalf("missing plugin env vars: %+v", envMap)
	}
	if envResp.Config["mode"] != "strict" {
		t.Fatalf("unexpected init config: %+v", envResp.Config)
	}

	// Concurrent RPC calls multiplex cleanly.
	var wg sync.WaitGroup
	for i := range 10 {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			payload, _ := json.Marshal(map[string]int{"i": idx})
			out, err := w.CallRPC(ctx, "echo", payload)
			if err != nil {
				t.Errorf("concurrent echo %d: %v", idx, err)
				return
			}
			var decoded map[string]int
			if json.Unmarshal(out, &decoded) != nil || decoded["i"] != idx {
				t.Errorf("mismatched echo %d: %s", idx, out)
			}
		}(i)
	}
	wg.Wait()

	// Middleware short-circuit & payload mutation.
	res, err := w.InvokeHook(ctx, middleware.HookHTTPRequest, middleware.HTTPRequestContext{
		Method:  "GET",
		Path:    "/test",
		Headers: map[string]string{"x-probe": "short"},
	})
	if err != nil || res.Action != middleware.ActionShortCircuit || res.Response == nil || res.Response.StatusCode != 200 {
		t.Fatalf("unexpected http short-circuit: %+v err=%v", res, err)
	}

	if err := w.Close(ctx); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if got := proctree.OpenLedger(dir).Reap(time.Second); len(got) != 0 {
		t.Fatalf("worker leaked in proctree.Ledger: %v", got)
	}
}

func TestProcessWorkerEmitValidationAndCircuitBreaker(t *testing.T) {
	prependSelfPath(t)
	dir := t.TempDir()

	var (
		emitted []eventbus.Envelope
		emu     sync.Mutex
	)
	crashedCh := make(chan error, 1)

	w, err := NewProcessWorker(WorkerOptions{
		Manifest:       testWorkerManifest(),
		InstallDir:     dir,
		DataDir:        dir,
		RestartBackoff: 10 * time.Millisecond,
		OnEmit: func(_ string, env eventbus.Envelope) error {
			emu.Lock()
			emitted = append(emitted, env)
			emu.Unlock()
			return nil
		},
		OnCrash: func(_ string, err error) {
			crashedCh <- err
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if err := w.Start(ctx); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = w.Close(context.Background()) }()

	// Invalid spoofed topics must be dropped; valid ext.<id>.* passes.
	_, _ = w.CallRPC(ctx, "emit", json.RawMessage(`{"type":"plugin.installed","payload":{"spoof":true}}`))
	_, _ = w.CallRPC(ctx, "emit", json.RawMessage(`{"type":"ext.other.hack","payload":{}}`))
	_, _ = w.CallRPC(ctx, "emit", json.RawMessage(`{"type":"ext.test.worker.ready","payload":{"ok":true}}`))

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		emu.Lock()
		n := len(emitted)
		emu.Unlock()
		if n > 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	emu.Lock()
	if len(emitted) != 1 || emitted[0].Type != "ext.test.worker.ready" {
		t.Fatalf("emitted = %+v, want only ext.test.worker.ready", emitted)
	}
	emu.Unlock()

	// Crash twice: worker recovers automatically and answers RPC.
	for i := range 2 {
		_, _ = w.CallRPC(ctx, "crash", nil)
		out, err := w.CallRPC(ctx, "echo", json.RawMessage(`{"afterCrash":true}`))
		if err != nil {
			t.Fatalf("expected recovery after crash %d: %v (%s)", i+1, err, out)
		}
	}

	// 3rd crash within 60s trips the circuit breaker.
	_, _ = w.CallRPC(ctx, "crash", nil)
	select {
	case crashErr := <-crashedCh:
		if !errors.Is(crashErr, ErrWorkerFailed) {
			t.Fatalf("crashErr = %v, want ErrWorkerFailed", crashErr)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for 3-crash circuit breaker")
	}

	if _, err := w.CallRPC(ctx, "echo", nil); !errors.Is(err, ErrWorkerFailed) {
		t.Fatalf("expected ErrWorkerFailed after breaker tripped, got %v", err)
	}
}

func TestProcessWorkerPreservesOversizedReadLoopError(t *testing.T) {
	prependSelfPath(t)
	dir := t.TempDir()
	w, err := NewProcessWorker(WorkerOptions{
		Manifest:       testWorkerManifest(),
		InstallDir:     dir,
		DataDir:        dir,
		RestartBackoff: 10 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := w.Start(ctx); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = w.Close(context.Background()) }()

	_, err = w.CallRPC(ctx, "oversized_reply", nil)
	if !errors.Is(err, ErrWorkerFailed) || !strings.Contains(err.Error(), "16 MiB line limit") {
		t.Fatalf("expected 16 MiB line limit error preserved, got %v", err)
	}
}

func TestProcessWorkerUpdateConfigAtomicOnFailure(t *testing.T) {
	prependSelfPath(t)
	dir := t.TempDir()
	w, err := NewProcessWorker(WorkerOptions{
		Manifest:   testWorkerManifest("fail-config"),
		InstallDir: dir,
		DataDir:    dir,
		Config:     map[string]any{"mode": "orig"},
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if err := w.Start(ctx); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = w.Close(context.Background()) }()

	if err := w.UpdateConfig(ctx, map[string]any{"mode": "rejected"}); err == nil {
		t.Fatal("expected UpdateConfig to fail when worker rejects config/update")
	}

	w.mu.Lock()
	gotMode := w.config["mode"]
	w.mu.Unlock()
	if gotMode != "orig" {
		t.Fatalf("w.config mutated on failed UpdateConfig: got %v, want orig", gotMode)
	}
}

func TestProcessWorkerKillsGrandchildrenOnCleanShutdown(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix proctree session test")
	}
	prependSelfPath(t)
	dir := t.TempDir()
	ledger := proctree.OpenLedger(dir)
	w, err := NewProcessWorker(WorkerOptions{
		Manifest:   testWorkerManifest(),
		InstallDir: dir,
		DataDir:    dir,
		Children:   ledger,
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if err := w.Start(ctx); err != nil {
		t.Fatal(err)
	}

	raw, err := w.CallRPC(ctx, "spawn_grandchild", nil)
	if err != nil {
		_ = w.Close(context.Background())
		t.Fatal(err)
	}
	var resp struct {
		PID int `json:"pid"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil || resp.PID <= 0 {
		_ = w.Close(context.Background())
		t.Fatalf("unexpected grandchild response %s (%v)", raw, err)
	}
	if _, err := proctree.StartTime(resp.PID); err != nil {
		_ = w.Close(context.Background())
		t.Fatalf("grandchild pid %d not alive before Close: %v", resp.PID, err)
	}

	if err := w.Close(ctx); err != nil {
		t.Fatal(err)
	}

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := proctree.StartTime(resp.PID); err != nil {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("grandchild pid %d survived clean plugin shutdown", resp.PID)
}
