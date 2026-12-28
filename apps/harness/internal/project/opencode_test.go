package project_test

import (
	"context"
	"strings"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/config"
	"github.com/ndolinschi/Octo/apps/harness/internal/events"
	"github.com/ndolinschi/Octo/apps/harness/internal/orchestrator"
	"github.com/ndolinschi/Octo/apps/harness/internal/project"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
)

func TestOpenCodeModelsValidationAndTierAlignment(t *testing.T) {
	store, err := projectstore.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	hub := events.NewHub()
	notes := project.NewNotes(store, hub)
	orch := orchestrator.New(store, hub, notes, orchestrator.Options{})
	t.Cleanup(func() { _ = orch.Shutdown(context.Background()) })
	svc := project.NewService(store, hub, orch, project.Defaults{Models: config.BuiltinModels(), MaxDepth: 3, Access: projectstore.AccessFull})

	for _, bad := range []config.Models{
		{Orchestrator: "opencode:"},
		{Fast: "opencode:   "},
		{Completion: "opencode:bad model"},
	} {
		if err := svc.ValidateModels(&bad); err == nil {
			t.Fatalf("expected error for invalid models %+v", bad)
		}
	}

	name := "oc-align"
	folders := []project.FolderInput{{Path: t.TempDir()}}
	p, err := svc.Create(context.Background(), project.Input{
		Name:    &name,
		Folders: &folders,
		Models:  &config.Models{Orchestrator: "opencode:gpt-5.2-codex"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if p.Models.Orchestrator != "opencode:gpt-5.2-codex" || p.Models.Fast != "opencode:gpt-5.2-codex" ||
		p.Models.Balanced != "opencode:gpt-5.2-codex" || p.Models.Deep != "opencode:gpt-5.2-codex" {
		t.Fatalf("aligned models = %+v", p.Models)
	}

	// Explicit fast override is preserved.
	p2, err := svc.Update(context.Background(), p.ID, project.Input{
		Models: &config.Models{Orchestrator: "opencode:claude-opus-4-6", Fast: "opencode:claude-haiku-4-5"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if p2.Models.Orchestrator != "opencode:claude-opus-4-6" || p2.Models.Fast != "opencode:claude-haiku-4-5" ||
		!strings.HasPrefix(p2.Models.Balanced, "opencode:") {
		t.Fatalf("updated models = %+v", p2.Models)
	}
}
