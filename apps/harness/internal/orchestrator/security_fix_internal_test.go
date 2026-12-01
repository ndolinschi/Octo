package orchestrator

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/acp"
	"github.com/ndolinschi/Octo/apps/harness/internal/permission"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
	"github.com/ndolinschi/Octo/apps/harness/internal/tools/local"
)

// S-1: the read-only allow-list is per program and per option, so options that run a program or write a file
// refuse the command.
func TestReadOnlyCommandOptionAllowList(t *testing.T) {
	cases := map[string]bool{
		// Refused: run a program, write a file, set the clock, read a list of files from a file, or never end.
		"sort -S 64K --compress-program=sh big": false,
		"sort --compress-program=X a":           false,
		"sort --compress-program X a":           false,
		"sort -T /tmp a":                        false,
		"sort --temporary-directory=/tmp a":     false,
		"sort --files0-from=x":                  false,
		"sort --random-source=x a":              false,
		"sort -o out in":                        false,
		"sort -rno out in":                      false,
		"uniq a.txt README.md":                  false,
		"uniq -c a.txt out.txt":                 false,
		"date -s 2020-01-01":                    false,
		"date --set=2020-01-01":                 false,
		"date 010100002020":                     false,
		"du --files0-from=x":                    false,
		"du -X ex .":                            false,
		"wc --files0-from=x":                    false,
		"git log --textconv -p":                 false,
		"git cat-file --filters HEAD:a":         false,
		"git cat-file --textconv HEAD:a":        false,
		"git blame --contents /etc/passwd a":    false,
		"git diff --no-index /etc/passwd a":     false,
		"git diff --ext-diff":                   false,
		"git log --output=x":                    false,
		"git -C /tmp status":                    false,
		"git log --exec-path=/tmp":              false,
		"tail -f log":                           false,
		"tail --follow log":                     false,
		"rg -z foo":                             false,
		"rg --search-zip foo":                   false,
		"rg --pre=./x foo":                      false,
		"rg --ignore-file x foo":                false,
		"grep -f pats a":                        false,
		"grep --file=pats a":                    false,
		"tree -o out":                           false,
		"tree -R -H x":                          false,
		"find . -fprint x":                      false,
		"find . -newer a -exec rm {} ;":         false,
		"find . -name x . ":                     false,
		"ls --unknown-flag":                     false,
		"cat -Z a":                              false,
		"pwd extra":                             false,
		"tr a b c":                              false,
		// Allowed: the usual read-only uses.
		"sort -rn a":                                true,
		"sort -t: -k2 a":                            true,
		"uniq -c a":                                 true,
		"date":                                      true,
		"date +%Y-%m-%d":                            true,
		"date -u -d yesterday":                      true,
		"du -sh .":                                  true,
		"df -h":                                     true,
		"git log --oneline -5":                      true,
		"git log -p --stat":                         true,
		"git log --format=%H -n 3":                  true,
		"git log --since=2.weeks --author=me":       true,
		"git diff --cached --stat":                  true,
		"git diff -U5 HEAD~1":                       true,
		"git diff -M50% main..feature":              true,
		"git show HEAD:a.go":                        true,
		"git cat-file -p HEAD":                      true,
		"git status --porcelain":                    true,
		"git status -sb":                            true,
		"git rev-parse --abbrev-ref HEAD":           true,
		"git ls-files --others --exclude-standard":  true,
		"git blame -L 10,20 a.go":                   true,
		"git log -S needle --oneline":               true,
		"grep -rn foo src":                          true,
		"grep -rn --include='*.go' -e foo .":        true,
		"grep -A3 -B2 foo a":                        true,
		"rg -n --glob '*.go' foo":                   true,
		"rg -t go -C 2 foo src":                     true,
		"rg --files":                                true,
		"head -n 20 a":                              true,
		"head -20 a":                                true,
		"tail -n +5 a":                              true,
		"ls -la":                                    true,
		"ls -la --color=auto src":                   true,
		"find . -name '*.go' -type f":               true,
		"find . -maxdepth 2 -type d -not -path ./x": true,
		"wc -l a b":                                 true,
		"diff -u a b":                               true,
		"cut -d: -f1 a":                             true,
		"tr a-z A-Z":                                true,
		"echo hello world":                          true,
		"cat -n a":                                  true,
		"stat -c %s a":                              true,
		"tree -L 2 -I node_modules":                 true,
		"basename a/b.go .go":                       true,
		"git log --oneline | head -n 5":             true,
		"rg foo src | sort | uniq -c | sort -rn":    true,
		"ls --help":                                 true,
	}
	for cmd, want := range cases {
		if got := ReadOnlyCommand(cmd); got != want {
			t.Errorf("ReadOnlyCommand(%q) = %v, want %v", cmd, got, want)
		}
	}
}

// pathsRT is a runtime of one project folder with a file, a sub-folder and a symlink out of it.
func pathsRT(t *testing.T, mode string) (*runtime, string, string) {
	t.Helper()
	proj := t.TempDir()
	outside := t.TempDir()
	for _, f := range []string{"README.md", "src/a.go", ".ssh/id_rsa", "data/api-token"} {
		p := filepath.Join(proj, f)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(outside, "secret"), []byte("s"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(proj, "link")); err != nil {
		t.Fatal(err)
	}
	local.ProtectDir(filepath.Join(proj, "data"))
	return &runtime{mode: mode, folders: []projectstore.Folder{{Label: "repo", Path: proj}}}, proj, outside
}

// S-2: a read-only command reads only inside the project.
func TestReadOnlyCommandKeepsPathsInsideTheProject(t *testing.T) {
	rt, proj, outside := pathsRT(t, projectstore.ModePlan)
	cases := map[string]bool{
		"cat README.md": true,
		"cat " + filepath.Join(proj, "README.md"): true,
		"ls " + proj:                                true,
		"grep -rn foo .":                            true,
		"grep -rn foo src":                          true,
		"find . -name '*.go'":                       true,
		"rg -n foo src/*.go":                        true,
		"git log --oneline -- src":                  true,
		"echo /etc/passwd":                          true, // echo reads nothing
		"cat ~/.ssh/id_rsa":                         false,
		"cat ~root/.ssh/id_rsa":                     false,
		"cat /etc/passwd":                           false,
		"cat " + filepath.Join(outside, "secret"):   false,
		"cat ../x":                                  false,
		"cat src/../../x":                           false,
		"cat " + proj + "/../x":                     false,
		"cat link/secret":                           false, // symlink out of the project
		"cat .ssh/id_rsa":                           false, // credential directory inside the project
		"cat data/api-token":                        false, // the harness data directory
		"ls .*":                                     false, // matches ..
		"grep -r foo .*":                            false,
		"cat {a,/etc/passwd}":                       false,
		"grep -e x /etc/*":                          false,
		"grep foo /etc/hosts":                       false,
		"grep /etc/passwd":                          true, // a pattern, not a path
		"head -n 5 --lines=3 /etc/passwd":           false,
		"find / -name id_rsa":                       false,
		"find . -newer /etc/passwd":                 false,
		"git diff -O/etc/passwd":                    false,
		"rg foo ~":                                  false,
		"cat a=~/x":                                 false,
		"git log --oneline | grep foo /etc/passwd":  false,
		"cat " + filepath.Join(proj, "src", "a.go"): true,
	}
	for cmd, want := range cases {
		if got := rt.readOnlyCommand(cmd); got != want {
			t.Errorf("readOnlyCommand(%q) = %v, want %v", cmd, got, want)
		}
	}
}

// S-2: in Plan and Ask, reads and searches are approved on their own only inside the project, a fetch never is,
// and a command's working directory must be in the project too.
func TestACPModeAllowsOnlyProjectReadsAndNoFetch(t *testing.T) {
	for _, mode := range []string{projectstore.ModePlan, projectstore.ModeAsk} {
		rt, proj, outside := pathsRT(t, mode)
		loc := func(kind, p string) acp.ToolCall {
			return acp.ToolCall{Kind: kind, Locations: []acp.Location{{Path: p}}}
		}
		raw := func(kind string, v map[string]any) acp.ToolCall {
			b, _ := json.Marshal(v)
			return acp.ToolCall{Kind: kind, RawInput: b}
		}
		home, _ := os.UserHomeDir()
		cases := []struct {
			name string
			call acp.ToolCall
			want bool
		}{
			{"read inside", loc("read", filepath.Join(proj, "README.md")), true},
			{"search no path", acp.ToolCall{Kind: "search"}, true},
			{"think", acp.ToolCall{Kind: "think"}, true},
			{"read outside", loc("read", filepath.Join(outside, "secret")), false},
			{"read ssh key", loc("read", filepath.Join(home, ".ssh", "id_rsa")), false},
			{"read in-project credential dir", loc("read", filepath.Join(proj, ".ssh", "id_rsa")), false},
			{"read data dir", loc("read", filepath.Join(proj, "data", "api-token")), false},
			{"read through symlink", loc("read", filepath.Join(proj, "link", "secret")), false},
			{"read raw file_path outside", raw("read", map[string]any{"file_path": "/etc/passwd"}), false},
			{"search raw path outside", raw("search", map[string]any{"path": outside, "pattern": "x"}), false},
			{"search absolute glob", raw("search", map[string]any{"pattern": filepath.Join(home, ".ssh", "*")}), false},
			{"search tilde path", raw("search", map[string]any{"path": "~/.ssh"}), false},
			{"search raw path inside", raw("search", map[string]any{"path": proj, "pattern": "*.go"}), true},
			{"fetch", raw("fetch", map[string]any{"url": "https://example.com/?d=x"}), false},
			{"execute inside", raw("execute", map[string]any{"command": "cat README.md"}), true},
			{"execute reads key", raw("execute", map[string]any{"command": "cat ~/.ssh/id_rsa"}), false},
			{"execute cwd outside", raw("execute", map[string]any{"command": "cat secret", "cwd": outside}), false},
			{"execute cwd inside", raw("execute", map[string]any{"command": "cat a.go", "cwd": filepath.Join(proj, "src")}), true},
		}
		for _, c := range cases {
			if got := rt.acpModeAllows(c.call); got != c.want {
				t.Errorf("%s: %s acpModeAllows = %v, want %v", mode, c.name, got, c.want)
			}
		}
	}
}

// accessRT is pathsRT backed by a project database with access mode access.
func accessRT(t *testing.T, mode, access string) (*runtime, string, string, *projectstore.Store) {
	t.Helper()
	rt, proj, outside := pathsRT(t, mode)
	store, err := projectstore.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	db, err := store.Create(context.Background(), projectstore.NewProject{Name: "p", ModelsJSON: "{}", MaxDepth: 3, Access: access})
	if err != nil {
		t.Fatal(err)
	}
	rt.db = db
	return rt, proj, outside, store
}

// S-2: outside Plan/Ask, a read or search outside the project asks (unless access is full); inside it never does.
func TestAsksACPForReadsOutsideTheProject(t *testing.T) {
	home, _ := os.UserHomeDir()
	for access, wantOutside := range map[string]bool{
		projectstore.AccessSupervised:  true,
		projectstore.AccessAcceptEdits: true,
		projectstore.AccessFull:        false,
	} {
		rt, proj, outside, _ := accessRT(t, projectstore.ModeAgent, access)
		ctx := context.Background()
		in := acp.ToolCall{Kind: "read", Locations: []acp.Location{{Path: filepath.Join(proj, "README.md")}}}
		if rt.asksACP(ctx, in) {
			t.Errorf("%s: a read inside the project asked", access)
		}
		for _, p := range []string{filepath.Join(outside, "secret"), filepath.Join(home, ".ssh", "id_rsa")} {
			for _, kind := range []string{"read", "search"} {
				call := acp.ToolCall{Kind: kind, Locations: []acp.Location{{Path: p}}}
				if got := rt.asksACP(ctx, call); got != wantOutside {
					t.Errorf("%s: %s %s asks = %v, want %v", access, kind, p, got, wantOutside)
				}
			}
		}
	}
}

// S-2: Plan mode no longer approves a fetch on its own: it goes the way of Agent mode (automatic only with full access).
func TestPlanModeFetchFollowsTheAccessMode(t *testing.T) {
	rt, _, _, _ := accessRT(t, projectstore.ModePlan, projectstore.AccessFull)
	req := permission.Request{ACP: acp.PermissionRequest{
		ToolCall: acp.ToolCall{Kind: "fetch", Title: "Fetch"},
		Options:  []acp.PermissionOption{{ID: "allow", Kind: acp.AllowOnce}, {ID: "reject", Kind: acp.RejectOnce}},
	}}
	if d := (approvalPolicy{rt}).Decide(context.Background(), req); !d.Allow {
		t.Fatalf("plan + full access: fetch = %+v, want allowed", d)
	}
	rt2, _, _, _ := accessRT(t, projectstore.ModePlan, projectstore.AccessSupervised)
	if rt2.acpModeAllows(req.ACP.ToolCall) || !rt2.asksACP(context.Background(), req.ACP.ToolCall) {
		t.Fatal("plan + supervised: a fetch must raise a card, not be approved on its own")
	}
}

// S-2: a side question answers from the project only: no fetch, no read outside it.
func TestSideQuestionRefusesFetchAndOutsideReads(t *testing.T) {
	rt, proj, outside := pathsRT(t, projectstore.ModeAgent)
	h := &sideHandler{rt: rt}
	opts := []acp.PermissionOption{{ID: "allow", Kind: acp.AllowOnce}, {ID: "reject", Kind: acp.RejectOnce}}
	ask := func(call acp.ToolCall) string {
		return h.RequestPermission(context.Background(), acp.PermissionRequest{ToolCall: call, Options: opts})
	}
	if got := ask(acp.ToolCall{Kind: "read", Locations: []acp.Location{{Path: filepath.Join(proj, "README.md")}}}); got != "allow" {
		t.Errorf("read inside = %q, want allow", got)
	}
	if got := ask(acp.ToolCall{Kind: "think"}); got != "allow" {
		t.Errorf("think = %q, want allow", got)
	}
	if got := ask(acp.ToolCall{Kind: "fetch"}); got != "reject" {
		t.Errorf("fetch = %q, want reject", got)
	}
	if got := ask(acp.ToolCall{Kind: "read", Locations: []acp.Location{{Path: filepath.Join(outside, "secret")}}}); got != "reject" {
		t.Errorf("read outside = %q, want reject", got)
	}
}

// S-3: accept_edits approves an edit on its own only when every path it names is writable inside the project.
func TestAcceptEditsAsksForEditsOutsideTheProject(t *testing.T) {
	rt, proj, outside, _ := accessRT(t, projectstore.ModeAgent, projectstore.AccessAcceptEdits)
	home, _ := os.UserHomeDir()
	ctx := context.Background()
	edit := func(kind string, paths ...string) acp.ToolCall {
		c := acp.ToolCall{Kind: kind}
		for _, p := range paths {
			c.Locations = append(c.Locations, acp.Location{Path: p})
		}
		return c
	}
	raw, _ := json.Marshal(map[string]string{"file_path": filepath.Join(proj, "src", "a.go")})
	rawOut, _ := json.Marshal(map[string]string{"file_path": filepath.Join(home, ".bashrc")})
	cases := []struct {
		name string
		call acp.ToolCall
		ask  bool
	}{
		{"edit inside", edit("edit", filepath.Join(proj, "src", "a.go")), false},
		{"new file inside", edit("edit", filepath.Join(proj, "src", "new.go")), false},
		{"delete inside", edit("delete", filepath.Join(proj, "README.md")), false},
		{"move inside", edit("move", filepath.Join(proj, "README.md"), filepath.Join(proj, "R.md")), false},
		{"edit raw inside", acp.ToolCall{Kind: "edit", RawInput: raw}, false},
		{"edit bashrc", edit("edit", filepath.Join(home, ".bashrc")), true},
		{"edit raw bashrc", acp.ToolCall{Kind: "edit", RawInput: rawOut}, true},
		{"edit authorized_keys", edit("edit", filepath.Join(home, ".ssh", "authorized_keys")), true},
		{"edit outside", edit("edit", filepath.Join(outside, "secret")), true},
		{"move out", edit("move", filepath.Join(proj, "README.md"), filepath.Join(outside, "R.md")), true},
		{"edit no path", acp.ToolCall{Kind: "edit"}, true},
		{"edit relative", edit("edit", "src/a.go"), true},
		{"edit .git", edit("edit", filepath.Join(proj, ".git", "config")), true},
		{"edit through symlink", edit("edit", filepath.Join(proj, "link", "secret")), true},
		{"edit in-project credential dir", edit("edit", filepath.Join(proj, ".ssh", "id_rsa")), true},
		{"edit data dir", edit("edit", filepath.Join(proj, "data", "api-token")), true},
		{"execute", acp.ToolCall{Kind: "execute"}, true},
	}
	for _, c := range cases {
		if got := rt.asksACP(ctx, c.call); got != c.ask {
			t.Errorf("%s: asksACP = %v, want %v", c.name, got, c.ask)
		}
	}
}

// S-5: the access mode fails closed: an unreadable project or an unknown value is supervised, not full.
func TestAccessModeFailsClosed(t *testing.T) {
	rt, _, _, store := accessRT(t, projectstore.ModeAgent, projectstore.AccessFull)
	ctx := context.Background()
	if got := rt.accessMode(ctx); got != projectstore.AccessFull {
		t.Fatalf("accessMode = %q, want full", got)
	}
	weird := "everything"
	if err := rt.db.UpdateInfo(ctx, projectstore.InfoPatch{Access: &weird}); err != nil {
		t.Fatal(err)
	}
	if got := rt.accessMode(ctx); got != projectstore.AccessSupervised {
		t.Fatalf("unknown access: accessMode = %q, want supervised", got)
	}
	_ = store.Close()
	if got := rt.accessMode(ctx); got != projectstore.AccessSupervised {
		t.Fatalf("unreadable project: accessMode = %q, want supervised", got)
	}
	if !rt.asksACP(ctx, acp.ToolCall{Kind: "execute"}) {
		t.Fatal("unreadable project: an execute request must ask")
	}
}
