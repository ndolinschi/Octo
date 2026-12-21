package orchestrator

import (
	"encoding/json"
	"testing"
)

func TestPreviewToolArgsRuneSafe(t *testing.T) {
	raw := json.RawMessage(`{"note":"日本語日本語日本語"}`)
	got := previewToolArgs(raw, 8)
	if got == "" {
		t.Fatal("empty preview")
	}
	if len([]rune(got)) > 9 {
		t.Fatalf("preview too long: %q", got)
	}
}
