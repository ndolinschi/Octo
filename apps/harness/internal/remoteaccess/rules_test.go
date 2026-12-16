package remoteaccess

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func TestClassifyTable(t *testing.T) {
	cases := []struct {
		method, path string
		want         Class
	}{
		{"GET", "/v1/projects", ClassRead},
		{"GET", "/v1/projects/p1", ClassRead},
		{"GET", "/v1/projects/p1/agents/a1/messages", ClassRead},
		{"GET", "/v1/projects/p1/files/content", ClassRead},
		{"GET", "/v1/projects/p1/events/poll", ClassRead},
		{"GET", "/v1/sessions", ClassRead},
		{"GET", "/v1/config", ClassRead},
		{"POST", "/v1/projects/p1/messages", ClassSend},
		{"POST", "/v1/projects/p1/sessions/s1/messages", ClassSend},
		{"POST", "/v1/projects/p1/approvals/ap1", ClassAnswer},
		{"POST", "/v1/projects/p1/inputs/in1", ClassAnswer},
		{"POST", "/v1/projects/p1/plans/pl1/approve", ClassAnswer},
		{"POST", "/v1/projects/p1/cancel", ClassStop},
		{"POST", "/v1/projects/p1/sessions/s1/stop", ClassStop},
		// Local only.
		{"GET", "/v1/settings", ClassDeny},
		{"PUT", "/v1/settings", ClassDeny},
		{"GET", "/v1/diagnostics", ClassDeny},
		{"GET", "/v1/fs/dirs", ClassDeny},
		{"POST", "/v1/fs/pick-folder", ClassDeny},
		{"GET", "/v1/remote", ClassDeny},
		{"POST", "/v1/remote/enable", ClassDeny},
		{"POST", "/v1/providers/x/recheck", ClassDeny},
		{"POST", "/v1/projects", ClassDeny},
		{"PATCH", "/v1/projects/p1", ClassDeny},
		{"DELETE", "/v1/projects/p1", ClassDeny},
		{"GET", "/v1/projects/p1/secrets", ClassDeny},
		{"PUT", "/v1/projects/p1/secrets/K", ClassDeny},
		{"GET", "/v1/projects/p1/lsp", ClassWorkspace},
		{"POST", "/v1/projects/p1/lsp/ts/sessions", ClassWorkspace},
		{"GET", "/v1/projects/p1/terminals", ClassWorkspace},
		{"POST", "/v1/projects/p1/terminals", ClassWorkspace},
		{"GET", "/v1/projects/p1/terminals/t1/events", ClassWorkspace},
		{"POST", "/v1/projects/p1/browser/proxy", ClassDeny},
		{"DELETE", "/v1/projects/p1/browser/proxy", ClassDeny},
		{"POST", "/v1/projects/p1/commands/test/run", ClassWorkspace},
		{"PUT", "/v1/projects/p1/files/content", ClassWorkspace},
		{"POST", "/v1/projects/p1/files/mkdir", ClassWorkspace},
		{"POST", "/v1/projects/p1/changes/c1/revert", ClassWorkspace},
		{"POST", "/v1/projects/p1/rewind", ClassWorkspace},
		{"POST", "/v1/projects/p1/complete", ClassWorkspace},
		{"PUT", "/v1/projects/p1/memory/notes.md", ClassWorkspace},
		{"POST", "/v1/projects/p1/notes", ClassWorkspace},
		{"POST", "/v1/projects/p1/reviews/r1/submit", ClassWorkspace},
		{"POST", "/mcp/s1", ClassDeny},
		// Bots: allowed remote operations.
		{"GET", "/v1/bots", ClassRead},
		{"GET", "/v1/bots/bot_1", ClassRead},
		{"GET", "/v1/bots/bot_1/thread", ClassRead},
		{"GET", "/v1/bots/bot_1/routines", ClassRead},
		{"GET", "/v1/bots/bot_1/routines/rtn_1/runs", ClassRead},
		{"GET", "/v1/bots/bot_1/library", ClassRead},
		{"GET", "/v1/bots/bot_1/handoffs", ClassRead},
		{"GET", "/v1/bot-skills", ClassRead},
		{"GET", "/v1/bots/computer", ClassRead},
		{"GET", "/v1/bots/events", ClassRead},
		{"POST", "/v1/bots/bot_1/messages", ClassSend},
		{"POST", "/v1/bots/bot_1/routines/rtn_1/test", ClassSend},
		{"PATCH", "/v1/bots/bot_1/routines/rtn_1", ClassSend},
		{"PATCH", "/v1/bots/bot_1/library/lib_1", ClassSend},
		{"POST", "/v1/bots/bot_1/stop", ClassStop},
		{"POST", "/v1/projects/__bots__/approvals/ap1", ClassAnswer},
		{"GET", "/v1/projects/__bots__/secrets", ClassDeny},
		// Bots: local-only mutations & webhooks.
		{"POST", "/v1/bots", ClassDeny},
		{"POST", "/v1/bots/bootstrap", ClassDeny},
		{"PATCH", "/v1/bots/settings", ClassDeny},
		{"PATCH", "/v1/bots/bot_1", ClassDeny},
		{"DELETE", "/v1/bots/bot_1", ClassDeny},
		{"POST", "/v1/bots/bot_1/routines", ClassDeny},
		{"DELETE", "/v1/bots/bot_1/routines/rtn_1", ClassDeny},
		{"POST", "/v1/bots/bot_1/routines/rtn_1/rotate-webhook", ClassDeny},
		{"POST", "/v1/bots/bot_1/library", ClassDeny},
		{"DELETE", "/v1/bots/bot_1/library/lib_1", ClassDeny},
		{"POST", "/v1/bots/computer/wake", ClassDeny},
		{"POST", "/v1/bots/computer/reset-temp", ClassDeny},
		{"POST", "/v1/bot-skills", ClassDeny},
		{"PATCH", "/v1/bot-skills/skl_1", ClassDeny},
		{"DELETE", "/v1/bot-skills/skl_1", ClassDeny},
		{"POST", "/v1/webhooks/routines/rtn_1", ClassDeny},
		// Extensions: local-only in v1.
		{"GET", "/v1/extensions", ClassDeny},
		{"POST", "/v1/extensions/install", ClassDeny},
		{"GET", "/v1/extensions/events", ClassDeny},
		{"GET", "/v1/extensions/octo.turn-auditor", ClassDeny},
		{"POST", "/v1/extensions/octo.turn-auditor/enable", ClassDeny},
		{"POST", "/v1/extensions/octo.turn-auditor/disable", ClassDeny},
		{"DELETE", "/v1/extensions/octo.turn-auditor", ClassDeny},
		{"GET", "/v1/extensions/octo.turn-auditor/config", ClassDeny},
		{"PUT", "/v1/extensions/octo.turn-auditor/config", ClassDeny},
		{"GET", "/v1/extensions/octo.turn-auditor/assets/frontend/index.js", ClassDeny},
		{"POST", "/v1/extensions/octo.turn-auditor/rpc/getStats", ClassDeny},
		{"POST", "/v1/extensions/octo.turn-auditor/events", ClassDeny},
		// Unknown routes, odd shapes.
		{"POST", "/v1/projects/p1/something-new", ClassDeny},
		{"GET", "/v1/whatever", ClassDeny},
		{"PUT", "/v1/projects/p1/x/files/content", ClassDeny},
		{"GET", "/v1/projects//agents", ClassDeny},
	}
	for _, c := range cases {
		if got, _ := Classify(c.method, c.path); got != c.want {
			t.Errorf("%s %s = %s, want %s", c.method, c.path, got, c.want)
		}
	}
}

// TestEveryBridgeRouteIsClassified reads the bridge's route table (its source) and fails for a /v1 route no rule
// names: a new route must be classified on purpose, not by the default deny.
func TestEveryBridgeRouteIsClassified(t *testing.T) {
	files, err := filepath.Glob(filepath.Join("..", "bridge", "*.go"))
	if err != nil || len(files) == 0 {
		t.Fatalf("bridge sources: %v", err)
	}
	route := regexp.MustCompile(`mux\.HandleFunc\("([A-Z]+) (/v1/[^"]*)"`)
	wild := regexp.MustCompile(`\{[^}]+\}`)
	n := 0
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		b, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		for _, m := range route.FindAllStringSubmatch(string(b), -1) {
			n++
			p := wild.ReplaceAllString(m[2], "x")
			if _, explicit := Classify(m[1], p); !explicit {
				t.Errorf("%s %s (%s) is not classified for remote devices (rules.go)", m[1], m[2], filepath.Base(f))
			}
		}
	}
	if n < 100 {
		t.Fatalf("found only %d bridge routes; the pattern no longer matches the source", n)
	}
}
