package modes_test

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/extensions"
	"github.com/ndolinschi/Octo/apps/harness/internal/middleware"
	"github.com/ndolinschi/Octo/apps/harness/internal/modes"
)

func TestMatchGlob(t *testing.T) {
	cases := []struct {
		pattern string
		target  string
		want    bool
	}{
		{"*.md", "README.md", true},
		{"*.md", "docs/guide/intro.md", true},
		{"*.md", "src/main.go", false},
		{"*_test.*", "foo_test.go", true},
		{"*_test.*", "pkg/sub/bar_test.ts", true},
		{"*_test.*", "pkg/sub/bar.ts", false},
		{"docs/**/*.md", "docs/a.md", true},
		{"docs/**/*.md", "docs/a/b/c.md", true},
		{"docs/**/*.md", "other/a.md", false},
		{"**/*.test.ts", "a.test.ts", true},
		{"**/*.test.ts", "src/ui/button.test.ts", true},
		{"src/?.go", "src/a.go", true},
		{"src/?.go", "src/ab.go", false},
		{"./docs/*.md", "/docs/readme.md", true},
		{".env*", ".env", true},
		{".env*", "config/.env.local", true},
	}
	for _, tc := range cases {
		if got := modes.MatchGlob(tc.pattern, tc.target); got != tc.want {
			t.Errorf("MatchGlob(%q, %q) = %v, want %v", tc.pattern, tc.target, got, tc.want)
		}
	}
}

func TestEvaluatePolicyPrecedence(t *testing.T) {
	docsWriter := &modes.ToolPolicy{
		Allow: []modes.ToolPolicyEntry{
			{ToolKind: "read"},
			{ToolKind: "search"},
			{ToolKind: "write", Paths: []string{"*.md"}},
			{ToolKind: "edit", Paths: []string{"*.md"}},
		},
		Deny: []modes.ToolPolicyEntry{
			{ToolKind: "exec", Reason: "no shell in docs writer"},
		},
	}
	testFixer := &modes.ToolPolicy{
		Allow: []modes.ToolPolicyEntry{
			{ToolKind: "read"},
			{ToolKind: "search"},
			{ToolKind: "edit", Paths: []string{"*_test.*"}},
			{ToolKind: "exec"},
		},
		Deny: []modes.ToolPolicyEntry{
			{ToolKind: "edit", Reason: "only test files may be edited"},
			{ToolKind: "write", Reason: "no new files in test fixer"},
		},
	}
	tieBreak := &modes.ToolPolicy{
		Allow: []modes.ToolPolicyEntry{{ToolKind: "write", Paths: []string{"*.md"}}},
		Ask:   []modes.ToolPolicyEntry{{ToolKind: "write", Paths: []string{"*.md"}}},
		Deny:  []modes.ToolPolicyEntry{{ToolKind: "write", Paths: []string{"*.md"}, Reason: "deny wins tie"}},
	}
	askVsAllow := &modes.ToolPolicy{
		Allow: []modes.ToolPolicyEntry{{ToolKind: "*"}},
		Ask:   []modes.ToolPolicyEntry{{ToolKind: "fetch"}},
	}

	cases := []struct {
		name   string
		policy *modes.ToolPolicy
		kind   middleware.ToolKind
		path   string
		want   modes.PolicyDecision
		reason string
	}{
		{"docs allow md write", docsWriter, middleware.ToolKindWrite, "docs/guide.md", modes.DecisionAllow, ""},
		{"docs unmatched go write", docsWriter, middleware.ToolKindWrite, "main.go", modes.DecisionUnmatched, ""},
		{"docs deny exec", docsWriter, middleware.ToolKindExec, "", modes.DecisionDeny, "no shell in docs writer"},
		{"test-fixer path-scoped allow beats unscoped deny", testFixer, middleware.ToolKindEdit, "pkg/foo_test.go", modes.DecisionAllow, ""},
		{"test-fixer unscoped deny blocks non-test edit", testFixer, middleware.ToolKindEdit, "pkg/foo.go", modes.DecisionDeny, "only test files may be edited"},
		{"test-fixer allows exec", testFixer, middleware.ToolKindExec, "", modes.DecisionAllow, ""},
		{"equal specificity tie-break deny > ask > allow", tieBreak, middleware.ToolKindWrite, "README.md", modes.DecisionDeny, "deny wins tie"},
		{"specific toolKind ask beats wildcard allow", askVsAllow, middleware.ToolKindFetch, "", modes.DecisionAsk, ""},
		{"wildcard allow matches read", askVsAllow, middleware.ToolKindRead, "a.go", modes.DecisionAllow, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, reason := modes.EvaluatePolicy(tc.policy, tc.kind, tc.path)
			if got != tc.want {
				t.Fatalf("decision = %q, want %q (reason=%q)", got, tc.want, reason)
			}
			if tc.reason != "" && reason != tc.reason {
				t.Fatalf("reason = %q, want %q", reason, tc.reason)
			}
		})
	}
}

func TestValidateSpec(t *testing.T) {
	valid := modes.ModeSpec{
		ID:       "docs-writer",
		Name:     "Docs Writer",
		BaseMode: modes.ModePlan,
		ToolPolicy: &modes.ToolPolicy{
			Allow: []modes.ToolPolicyEntry{{ToolKind: "write", Paths: []string{"*.md"}}},
		},
	}
	if err := modes.ValidateSpec(valid); err != nil {
		t.Fatalf("expected valid spec: %v", err)
	}
	bad := []modes.ModeSpec{
		{ID: "plan", Name: "Reserved"},
		{ID: "Bad-ID", Name: "Uppercase"},
		{ID: "good", Name: ""},
		{ID: "good", Name: "BadBase", BaseMode: "godmode"},
		{ID: "good", Name: "BadKind", ToolPolicy: &modes.ToolPolicy{Deny: []modes.ToolPolicyEntry{{ToolKind: "bogus"}}}},
		{ID: "good", Name: "EmptyEntry", ToolPolicy: &modes.ToolPolicy{Allow: []modes.ToolPolicyEntry{{}}}},
	}
	for _, s := range bad {
		if err := modes.ValidateSpec(s); err == nil {
			t.Errorf("expected ValidateSpec(%+v) to fail", s)
		}
	}
}

func TestStoreCRUDAndExportZipRoundTrip(t *testing.T) {
	dir := t.TempDir()
	st, err := modes.OpenStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	spec := modes.ModeSpec{
		ID:           "reviewer",
		Name:         "Reviewer",
		Icon:         "eye",
		Description:  "Read-only code review mode",
		BaseMode:     modes.ModePlan,
		SystemPrompt: "Review carefully without editing.",
		ToolPolicy: &modes.ToolPolicy{
			Allow: []modes.ToolPolicyEntry{{ToolKind: "read"}, {ToolKind: "search"}},
			Deny:  []modes.ToolPolicyEntry{{ToolKind: "write"}, {ToolKind: "edit"}, {ToolKind: "exec"}},
			Ask:   []modes.ToolPolicyEntry{{ToolKind: "fetch"}},
		},
	}
	created, err := st.Create(spec)
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	if created.ID != "reviewer" || created.CreatedAt.IsZero() {
		t.Fatalf("unexpected created mod: %+v", created)
	}
	if _, err := st.Create(spec); err == nil {
		t.Fatal("expected duplicate Create error")
	}

	// Verify 0600 file permissions and persistence across reopen.
	fi, err := os.Stat(filepath.Join(dir, "mods.json"))
	if err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("mods.json mode=%v err=%v", fi.Mode().Perm(), err)
	}
	st2, err := modes.OpenStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	if list := st2.List(); len(list) != 1 || list[0].Name != "Reviewer" {
		t.Fatalf("reopened list = %+v", list)
	}

	spec.Description = "Updated review mode"
	updated, err := st2.Update("reviewer", spec)
	if err != nil || updated.Description != "Updated review mode" {
		t.Fatalf("Update = %+v err=%v", updated, err)
	}

	// Export .zip and verify it extracts & validates cleanly as an octo.plugin/v1 package.
	zipBytes, filename, err := modes.ExportZip(updated.ModeSpec)
	if err != nil {
		t.Fatalf("ExportZip: %v", err)
	}
	if filename != "reviewer.octo-plugin.zip" {
		t.Fatalf("filename = %q", filename)
	}
	res, err := extensions.ExtractZip(zipBytes, t.TempDir())
	if err != nil {
		t.Fatalf("ExtractZip on exported mod zip failed: %v", err)
	}
	if res.Manifest.APIVersion != extensions.APIVersion || len(res.Manifest.Modes) != 1 || res.Manifest.Modes[0].ID != "reviewer" {
		t.Fatalf("unexpected exported manifest: %+v", res.Manifest)
	}

	// Trailing '-' or '_' on a valid mod ID must still produce a valid plugin ID.
	dashZip, _, err := modes.ExportZip(modes.ModeSpec{ID: "review-", Name: "Dash End"})
	if err != nil {
		t.Fatalf("ExportZip(review-): %v", err)
	}
	if _, err := extensions.ExtractZip(dashZip, t.TempDir()); err != nil {
		t.Fatalf("ExtractZip(review-): %v", err)
	}

	if err := st2.Delete("reviewer"); err != nil {
		t.Fatalf("Delete: %v", err)
	}
	if len(st2.List()) != 0 {
		t.Fatalf("expected empty list after delete")
	}
}
