package orchestrator_test

import (
	"context"
	"encoding/json"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/fakeacp"
	"github.com/ndolinschi/Octo/apps/harness/internal/middleware"
	"github.com/ndolinschi/Octo/apps/harness/internal/mockllm"
	"github.com/ndolinschi/Octo/apps/harness/internal/orchestrator"
	"github.com/ndolinschi/Octo/apps/harness/internal/plugins"
)

func TestACPAfterTurnUsageNullWhenUnreportedAndPopulatedWhenReported(t *testing.T) {
	pipe := middleware.NewPipeline(middleware.Options{})
	var mu sync.Mutex
	var recorded []middleware.AfterTurnContext
	var rawJSONs []string

	if err := pipe.Register(middleware.Registration{
		OwnerID:  "usage-observer",
		Hook:     middleware.HookAfterTurn,
		Priority: 10,
		Handler: func(_ context.Context, payload any) (middleware.Result, error) {
			at := payload.(middleware.AfterTurnContext)
			b, _ := json.Marshal(at)
			mu.Lock()
			recorded = append(recorded, at)
			rawJSONs = append(rawJSONs, string(b))
			mu.Unlock()
			return middleware.Result{Action: middleware.ActionContinue}, nil
		},
	}); err != nil {
		t.Fatal(err)
	}

	// Case 1: ACP agent reports NO usage -> Usage MUST be nil and marshal as "usage":null.
	agNoUsage := fakeAgent("no-usage-acp", true)
	// Case 2: ACP agent reports per-prompt usage + cumulative cost -> Usage MUST be populated.
	agWithUsage := fakeAgent("with-usage-acp", true)
	agWithUsage.Env[fakeacp.EnvPromptUsage] = "42"

	r := newACPRigOpts(t, mockllm.New(0), func(o *orchestrator.Options) {
		o.Middleware = pipe
	}, agNoUsage, agWithUsage)

	folder := t.TempDir()
	// Project 1: no-usage ACP.
	p1ID := createACPProject(t, r, "acp-no-usage", folder, plugins.ACPPrefix+"no-usage-acp")
	runSingleACPTurn(t, r, p1ID, "[no-usage]")

	// Project 2: with-usage ACP.
	p2ID := createACPProject(t, r, "acp-with-usage", folder, plugins.ACPPrefix+"with-usage-acp")
	runSingleACPTurn(t, r, p2ID, "[cum-cost]")

	mu.Lock()
	defer mu.Unlock()
	if len(recorded) != 2 {
		t.Fatalf("expected 2 afterTurn calls, got %d", len(recorded))
	}
	if recorded[0].Usage != nil {
		t.Fatalf("expected nil Usage when ACP reports none, got %+v", recorded[0].Usage)
	}
	if !strings.Contains(rawJSONs[0], `"usage":null`) {
		t.Fatalf("expected explicit \"usage\":null in JSON, got %s", rawJSONs[0])
	}
	if recorded[1].Usage == nil || recorded[1].Usage.OutputTokens == 0 {
		t.Fatalf("expected populated Usage when ACP reports usage, got %+v (json=%s)", recorded[1].Usage, rawJSONs[1])
	}
	_ = time.Second
}
