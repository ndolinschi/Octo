package project_test

import (
	"context"
	"strings"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/config"
	"github.com/ndolinschi/Octo/apps/harness/internal/events"
	"github.com/ndolinschi/Octo/apps/harness/internal/orchestrator"
	"github.com/ndolinschi/Octo/apps/harness/internal/plugins"
	"github.com/ndolinschi/Octo/apps/harness/internal/project"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
	"github.com/ndolinschi/Octo/apps/harness/internal/providers"
	"github.com/ndolinschi/Octo/apps/harness/internal/usererr"
)

type staticACPAgents []plugins.Agent

func (s staticACPAgents) Agents() []plugins.Agent { return s }

type fakeProviderSource struct{ snap providers.Response }

func (f fakeProviderSource) Snapshot() providers.Response { return f.snap }

func newProjectTestService(t *testing.T, opts ...project.ServiceOption) *project.Service {
	t.Helper()
	store, err := projectstore.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	hub := events.NewHub()
	notes := project.NewNotes(store, hub)
	orch := orchestrator.New(store, hub, notes, orchestrator.Options{})
	t.Cleanup(func() { _ = orch.Shutdown(context.Background()) })
	return project.NewService(store, hub, orch, project.Defaults{Models: config.BuiltinModels(), MaxDepth: 3, Access: projectstore.AccessFull}, opts...)
}

func TestLimitFallbackValidationAndPersistence(t *testing.T) {
	agents := staticACPAgents{
		{ID: "claude-code", Label: "Claude Code", Available: true},
		{ID: "claude-code@work", Label: "Claude Code · Work", AccountOf: "claude-code", Available: true},
		{ID: "copilot", Label: "GitHub Copilot", Available: true},
		{ID: "down", Label: "Down", Available: false, UnavailableReason: "not found"},
	}
	svc := newProjectTestService(t, project.WithACPAgents(agents))
	ctx := context.Background()
	name := "fallback-proj"
	folders := []project.FolderInput{{Path: t.TempDir()}}

	// Valid list: ACP agent, ACP account, OpenCode ref, and built-in model/tier (max 4 entries).
	valid := []string{"acp:claude-code@work", "acp:copilot", "opencode:claude-sonnet-4-5", "deep"}
	p, err := svc.Create(ctx, project.Input{
		Name:    &name,
		Folders: &folders,
		Models:  &config.Models{Orchestrator: "acp:claude-code", LimitFallback: valid},
	})
	if err != nil {
		t.Fatalf("Create valid limit_fallback: %v", err)
	}
	if strings.Join(p.Models.LimitFallback, ",") != strings.Join(valid, ",") {
		t.Fatalf("created limit_fallback = %v, want %v", p.Models.LimitFallback, valid)
	}
	reloaded, err := svc.Get(ctx, p.ID)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(reloaded.Models.LimitFallback, ",") != strings.Join(valid, ",") {
		t.Fatalf("reloaded limit_fallback = %v, want %v", reloaded.Models.LimitFallback, valid)
	}

	// nil LimitFallback leaves it unchanged when patching something else.
	p2, err := svc.Update(ctx, p.ID, project.Input{Models: &config.Models{Fast: "fast"}})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(p2.Models.LimitFallback, ",") != strings.Join(valid, ",") {
		t.Fatalf("nil LimitFallback changed existing list: %v", p2.Models.LimitFallback)
	}

	// Validation errors (all formatted as models.limit_fallback: ... -> InvalidModelSetting).
	badCases := []struct {
		name string
		list []string
	}{
		{"empty element", []string{""}},
		{"whitespace", []string{"claude sonnet"}},
		{"duplicate", []string{"acp:copilot", "acp:copilot"}},
		{"unknown agent", []string{"acp:ghost"}},
		{"unavailable agent", []string{"acp:down"}},
		{"bad opencode", []string{"opencode:"}},
		{"ollama tag", []string{"ollama:qwen2.5-coder:1.5b"}},
		{"small tier", []string{"small"}},
		{"completion off", []string{"off"}},
		{"judge auto", []string{"auto"}},
		{"self reference to existing orchestrator", []string{"acp:claude-code"}},
		{"more than 4 entries", []string{"acp:claude-code@work", "acp:copilot", "opencode:claude-sonnet-4-5", "fast", "deep"}},
	}
	for _, tc := range badCases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := svc.Update(ctx, p.ID, project.Input{Models: &config.Models{LimitFallback: tc.list}})
			if err == nil {
				t.Fatalf("expected error for %v", tc.list)
			}
			pe, ok := err.(*project.Error)
			if !ok {
				t.Fatalf("err type = %T (%v), want *project.Error", err, err)
			}
			if !strings.HasPrefix(pe.Message, "models.limit_fallback:") {
				t.Fatalf("message = %q, want models.limit_fallback: prefix", pe.Message)
			}
			if cat := pe.Catalogue(); cat.Message != usererr.InvalidModelSetting().Message {
				t.Fatalf("catalogue = %+v", cat)
			}
		})
	}

	// Self reference on Create (even when falling back to default orchestrator).
	_, err = svc.Create(ctx, project.Input{
		Name:    &name,
		Folders: &[]project.FolderInput{{Path: t.TempDir()}},
		Models:  &config.Models{LimitFallback: []string{config.BuiltinModels().Orchestrator}},
	})
	if err == nil || !strings.Contains(err.Error(), "models.limit_fallback:") {
		t.Fatalf("expected self-reference error on Create, got %v", err)
	}

	// Changing only Orchestrator to a value that was in limit_fallback prunes it cleanly.
	p3, err := svc.Update(ctx, p.ID, project.Input{Models: &config.Models{Orchestrator: "acp:copilot"}})
	if err != nil {
		t.Fatalf("orchestrator-only update failed: %v", err)
	}
	wantPruned := "acp:claude-code@work,opencode:claude-sonnet-4-5,deep"
	if strings.Join(p3.Models.LimitFallback, ",") != wantPruned {
		t.Fatalf("pruned limit_fallback = %v, want %s", p3.Models.LimitFallback, wantPruned)
	}

	// Empty non-nil slice clears limit_fallback.
	p4, err := svc.Update(ctx, p.ID, project.Input{Models: &config.Models{LimitFallback: []string{}}})
	if err != nil {
		t.Fatal(err)
	}
	if len(p4.Models.LimitFallback) != 0 {
		t.Fatalf("empty slice should clear limit_fallback, got %v", p4.Models.LimitFallback)
	}
}

func TestLimitFallbackDefaultsCloneAndModelsUnavailable(t *testing.T) {
	m := config.BuiltinModels()
	m.LimitFallback = []string{"acp:copilot", "opencode:claude-sonnet-4-5"}
	agents := staticACPAgents{{ID: "copilot", Label: "GitHub Copilot", Available: true}}
	prov := fakeProviderSource{snap: providers.Response{
		Providers: []providers.Provider{
			{ID: "api", Kind: "api", State: providers.StateReady},
			{ID: "copilot", Kind: "agent", Label: "GitHub Copilot", State: providers.StateNotLoggedIn, Reason: "Not logged in."},
			{ID: "opencode-api", Kind: "api", Label: "OpenCode API", State: providers.StateNotConnected, Reason: "Add OPENCODE_API_KEY."},
		},
	}}
	svc := newProjectTestService(t, project.WithACPAgents(agents), project.WithProviders(prov))
	dSvc := project.NewService(nil, nil, nil, project.Defaults{Models: m, MaxDepth: 3, Access: projectstore.AccessFull})
	gotDef := dSvc.Defaults()
	gotDef.Models.LimitFallback[0] = "mutated"
	if dSvc.Defaults().Models.LimitFallback[0] != "acp:copilot" {
		t.Fatal("Defaults() shared LimitFallback slice")
	}

	ctx := context.Background()
	name := "unavail-fallback"
	p, err := svc.Create(ctx, project.Input{
		Name:    &name,
		Folders: &[]project.FolderInput{{Path: t.TempDir()}},
		Models:  &config.Models{LimitFallback: []string{"acp:copilot", "opencode:claude-sonnet-4-5"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	var fields []string
	for _, issue := range p.ModelsUnavailable {
		if issue.Field == "limit_fallback" {
			fields = append(fields, issue.Model)
		}
	}
	if strings.Join(fields, ",") != "acp:copilot,opencode:claude-sonnet-4-5" {
		t.Fatalf("models_unavailable limit_fallback = %v (all=%+v)", fields, p.ModelsUnavailable)
	}
}
