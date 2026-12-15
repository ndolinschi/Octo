package plugins_test

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/plugins"
	subscriptionagents "github.com/ndolinschi/Octo/apps/harness/plugins-examples/subscription-agents"
)

func TestBuiltinSubscriptionAgentsLoad(t *testing.T) {
	reg := plugins.Load(context.Background(), t.TempDir(), nil, nil, plugins.WithBuiltin(subscriptionagents.Manifest))
	ps := reg.Plugins()
	if len(ps) != 1 || ps[0].Name != subscriptionagents.Name || !ps[0].Builtin || len(ps[0].Errors) != 0 {
		t.Fatalf("plugins = %+v", ps)
	}
	if _, ok := reg.Agent("claude-code"); !ok || len(ps[0].Agents) != 12 {
		t.Fatalf("agents = %d", len(ps[0].Agents))
	}
	raw, err := json.Marshal(ps[0])
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	_ = json.Unmarshal(raw, &m)
	if m["builtin"] != true {
		t.Fatalf("json = %s, want builtin:true", raw)
	}
}

// The embedded manifest is the file on disk, not a copy.
func TestBuiltinManifestIsTheExampleFile(t *testing.T) {
	disk := plugins.Load(context.Background(), t.TempDir(), []string{filepath.Join("..", "..", "plugins-examples", "subscription-agents")}, nil)
	emb := plugins.Load(context.Background(), t.TempDir(), nil, nil, plugins.WithBuiltin(subscriptionagents.Manifest))
	a, b := disk.Agents(), emb.Agents()
	if len(a) != len(b) || len(a) == 0 {
		t.Fatalf("disk %d agents, embedded %d", len(a), len(b))
	}
	for i := range a {
		if a[i].ID != b[i].ID || a[i].Command != b[i].Command && filepath.Base(a[i].Command) != filepath.Base(b[i].Command) {
			t.Fatalf("agent %d differs: %+v vs %+v", i, a[i], b[i])
		}
	}
	if p := disk.Plugins()[0]; p.Builtin {
		t.Fatal("a directory plugin is not built in")
	}
}

func TestBuiltinOffWithoutTheOption(t *testing.T) {
	reg := plugins.Load(context.Background(), t.TempDir(), nil, nil)
	if len(reg.Plugins()) != 0 || len(reg.Agents()) != 0 {
		t.Fatalf("plugins = %+v", reg.Plugins())
	}
}

func TestDirectoryPluginOfTheSameNameOverridesBuiltin(t *testing.T) {
	data := t.TempDir()
	writePlugin(t, filepath.Join(data, "plugins"), "mine", `{"name":"subscription-agents","version":"9.9",
	  "agents":[{"id":"only-mine","command":"sh"}]}`)
	reg := plugins.Load(context.Background(), data, nil, nil, plugins.WithBuiltin(subscriptionagents.Manifest))
	ps := reg.Plugins()
	if len(ps) != 1 {
		t.Fatalf("plugins = %+v", ps)
	}
	p := ps[0]
	if p.Builtin || p.Version != "9.9" || len(p.Errors) != 0 || len(p.Agents) != 1 || p.Agents[0].ID != "only-mine" {
		t.Fatalf("plugin = %+v", p)
	}
	if _, ok := reg.Agent("claude-code"); ok {
		t.Fatal("the built-in agents must be gone when overridden")
	}
}

func TestDirectoryPluginInExtraDirOverridesBuiltin(t *testing.T) {
	extra := t.TempDir()
	dir := writePlugin(t, extra, "x", `{"name":"subscription-agents","version":"2","agents":[{"id":"x1","command":"sh"}]}`)
	reg := plugins.Load(context.Background(), t.TempDir(), []string{dir}, nil, plugins.WithBuiltin(subscriptionagents.Manifest))
	if ps := reg.Plugins(); len(ps) != 1 || ps[0].Builtin || ps[0].Version != "2" {
		t.Fatalf("plugins = %+v", ps)
	}
}

// A different plugin that already owns an agent id wins it quietly: the
// built-in one is skipped, with no error on either plugin.
func TestBuiltinAgentIDClashIsSilent(t *testing.T) {
	data := t.TempDir()
	writePlugin(t, filepath.Join(data, "plugins"), "custom", `{"name":"custom","version":"1","agents":[{"id":"claude-code","command":"sh"}]}`)
	reg := plugins.Load(context.Background(), data, nil, nil, plugins.WithBuiltin(subscriptionagents.Manifest))
	ps := reg.Plugins()
	if len(ps) != 2 {
		t.Fatalf("plugins = %+v", ps)
	}
	for _, p := range ps {
		if len(p.Errors) != 0 {
			t.Errorf("%s has errors %v", p.Name, p.Errors)
		}
	}
	ag, _ := reg.Agent("claude-code")
	if ag.Command == "" || filepath.Base(ag.Command) != "sh" {
		t.Fatalf("claude-code = %+v, want the custom plugin's", ag)
	}
	if ps[1].Name != subscriptionagents.Name || len(ps[1].Agents) != 11 {
		t.Fatalf("builtin = %+v", ps[1])
	}
}

// flatRate choices of the built-in subscription-agents entries (documented in
// the plugin README): agents that front arbitrary providers or forward a
// per-token key by default are not flat-rate; Grok and Claude Code are, until their
// billingEnv key (XAI_API_KEY, ANTHROPIC_API_KEY) is in the environment they get.
func TestBuiltinFlatRateChoices(t *testing.T) {
	reg := plugins.Load(context.Background(), t.TempDir(), nil, nil, plugins.WithBuiltin(subscriptionagents.Manifest))
	want := map[string]bool{
		"claude-code": true, "copilot": true, "codex": true, "cursor": true, "antigravity": true, "gemini": true, "devin": true,
		"grok": true, "opencode": false, "droid": false, "omp": false, "pi": false,
	}
	for _, a := range reg.Agents() {
		if w, ok := want[a.ID]; !ok || a.FlatRate != w {
			t.Errorf("agent %s flat_rate = %v, want %v (listed %v)", a.ID, a.FlatRate, w, ok)
		}
		delete(want, a.ID)
	}
	if len(want) != 0 {
		t.Errorf("agents missing: %v", want)
	}
}

// The owner's default routing strengths of the built-in entries; a copied
// manifest may change them.
func TestBuiltinStrengths(t *testing.T) {
	reg := plugins.Load(context.Background(), t.TempDir(), nil, nil, plugins.WithBuiltin(subscriptionagents.Manifest))
	want := map[string][]string{
		"claude-code": {"easy", "medium", "hard"}, "codex": {"easy", "medium", "hard"},
		"copilot": {"easy", "medium"}, "cursor": {"easy", "medium"},
	}
	for _, a := range reg.Agents() {
		if w := want[a.ID]; fmt.Sprint(a.Strengths) != fmt.Sprint(w) && !(len(w) == 0 && len(a.Strengths) == 0) {
			t.Errorf("agent %s strengths = %v, want %v", a.ID, a.Strengths, w)
		}
	}
}

// pi's hint says "Needs pi on PATH": it requires it. The npx-run adapters of
// Claude Code and Codex carry no requires (see the plugin README).
func TestBuiltinRequires(t *testing.T) {
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "npx"), []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin)
	reg := plugins.Load(context.Background(), t.TempDir(), nil, nil, plugins.WithBuiltin(subscriptionagents.Manifest))
	if cc, _ := reg.Agent("claude-code"); !cc.Available || cc.UnavailableReason != "" {
		t.Fatalf("claude-code = %+v", cc)
	}
	pi, ok := reg.Agent("pi")
	if !ok || pi.Available || !strings.Contains(pi.UnavailableReason, `"pi"`) {
		t.Fatalf("pi = %+v", pi)
	}
}

// R1.3: the three agents the owner uses come first, each with install and login text.
func TestBuiltinFirstThreeAgentsHaveInstallAndLoginText(t *testing.T) {
	reg := plugins.Load(context.Background(), t.TempDir(), nil, nil, plugins.WithBuiltin(subscriptionagents.Manifest))
	got := reg.Agents()
	for i, id := range []string{"claude-code", "copilot", "grok"} {
		if got[i].ID != id {
			t.Fatalf("agent %d = %s, want %s", i, got[i].ID, id)
		}
		if got[i].InstallHint == "" || got[i].Hint == "" {
			t.Errorf("%s: install %q, login %q", id, got[i].InstallHint, got[i].Hint)
		}
	}
	for id, want := range map[string][]string{
		"claude-code": {"/login", "npm install -g @anthropic-ai/claude-code"},
		"copilot":     {"/login", "COPILOT_GITHUB_TOKEN", "Copilot Requests", "npm install -g @github/copilot"},
		"grok":        {"grok login", "XAI_API_KEY", "per-token billing"},
	} {
		a, _ := reg.Agent(id)
		text := a.Hint + " " + a.InstallHint
		for _, w := range want {
			if !strings.Contains(text, w) {
				t.Errorf("%s: install+login text lacks %q: %s", id, w, text)
			}
		}
	}
}

// Facts from the real Grok CLI 1.0.77 and the Codex adapter live in the manifest.
func TestBuiltinGrokAndCodexFacts(t *testing.T) {
	reg := plugins.Load(context.Background(), t.TempDir(), nil, nil, plugins.WithBuiltin(subscriptionagents.Manifest))
	byID := map[string]plugins.Agent{}
	for _, a := range reg.Agents() {
		byID[a.ID] = a
	}
	g := byID["grok"]
	if !strings.Contains(g.InstallHint, "npm install -g @xai-official/grok") || strings.Contains(g.InstallHint, "curl") {
		t.Errorf("grok install = %q", g.InstallHint)
	}
	for _, want := range []string{"grok login", "grok login --device-auth"} {
		if !strings.Contains(g.Hint, want) {
			t.Errorf("grok hint %q lacks %q", g.Hint, want)
		}
	}
	if g.ProbeNotLoggedIn == nil || !g.ProbeNotLoggedIn.MatchString("You are not authenticated.") || g.ProbeNotLoggedIn.MatchString("grok-4 grok-4-fast") {
		t.Errorf("grok not-logged-in pattern = %v", g.ProbeNotLoggedIn)
	}
	if got := strings.Join(append([]string{g.Command}, g.Launch.Args...), " "); got != "grok agent {modelArgs} stdio" && !strings.HasSuffix(got, "agent {modelArgs} stdio") {
		t.Errorf("grok command = %q, the verified command line must stay", got)
	}
	c := byID["codex"]
	if !slices.Contains(c.Requires, "codex") || !strings.Contains(c.InstallHint, "npm install -g @openai/codex") {
		t.Errorf("codex requires %v, install %q", c.Requires, c.InstallHint)
	}
	if byID["copilot"].ProbeCommand != "" {
		t.Errorf("copilot has a login probe the harness cannot source: %q", byID["copilot"].ProbeCommand)
	}
}

// The Antigravity entry follows Google's agy acp documentation: the ACP
// subcommand, the CLI's default install folder, the 1.5.0 minimum read from
// `agy --version`, the tool server over stdio (HTTP MCP servers need
// --process-per-session), only the API-key auth method (and only with
// GEMINI_API_KEY set), never the browser or terminal sign-ins, and a copyable
// login and install command.
func TestBuiltinAntigravityEntry(t *testing.T) {
	reg := plugins.Load(context.Background(), t.TempDir(), nil, nil, plugins.WithBuiltin(subscriptionagents.Manifest))
	a, ok := reg.Agent("antigravity")
	if !ok {
		t.Fatal("no antigravity agent")
	}
	if filepath.Base(a.Command) != "agy" || strings.Join(a.Args, " ") != "acp" || a.Verified {
		t.Fatalf("launch = %s %v verified=%v", a.Command, a.Args, a.Verified)
	}
	if !slices.Equal(a.SearchPaths, []string{"~/.local/bin"}) || a.MinVersion != "1.5.0" || filepath.Base(a.VersionCommand) != "agy" ||
		!slices.Equal(a.VersionArgs, []string{"--version"}) || a.MCPTransport != plugins.MCPTransportStdio {
		t.Fatalf("version/transport/search = %+v", a)
	}
	if len(a.AuthMethods) != 1 || a.AuthMethods[0].ID != "gemini-api-key" || a.AuthMethods[0].RequiresEnv != "GEMINI_API_KEY" {
		t.Fatalf("auth methods = %+v", a.AuthMethods)
	}
	for _, id := range []string{"oauth-personal", "oauth-business", "agent-platform", "terminal-login"} {
		if !slices.Contains(a.AuthSkip, id) {
			t.Errorf("auth.skip lacks %s", id)
		}
	}
	if a.LoginCmd() != "agy acp --login" || a.InstallCmd() != "curl -fsSL https://antigravity.google/cli/install.sh | bash" {
		t.Fatalf("login %q install %q", a.LoginCmd(), a.InstallCmd())
	}
	if a.ProbeCommand != "" || a.ModelsCommand != nil || len(a.Models) != 0 {
		t.Fatalf("agy documents no status command and no model list output: probe %q models %v", a.ProbeCommand, a.Models)
	}
	if !slices.Equal(a.BillingEnv, []string{"GEMINI_API_KEY"}) || !a.FlatRate || a.Env["GEMINI_API_KEY"] != "" {
		t.Fatalf("billing = %v flat=%v env=%v", a.BillingEnv, a.FlatRate, a.Env)
	}
}

func TestBuiltinOpenCodeEntry(t *testing.T) {
	reg := plugins.Load(context.Background(), t.TempDir(), nil, nil, plugins.WithBuiltin(subscriptionagents.Manifest))
	a, ok := reg.Agent("opencode")
	if !ok {
		t.Fatal("no opencode agent")
	}
	if a.FlatRate || filepath.Base(a.Command) != "opencode" || !slices.Equal(a.Args, []string{"acp"}) {
		t.Fatalf("opencode = %+v", a)
	}
	if !slices.Equal(a.SearchPaths, []string{"~/.opencode/bin", "~/.local/bin"}) {
		t.Fatalf("searchPaths = %v", a.SearchPaths)
	}
	if a.InstallCmd() != "curl -fsSL https://opencode.ai/install | bash" {
		t.Fatalf("install cmd = %q", a.InstallCmd())
	}
	if filepath.Base(a.ProbeCommand) != "opencode" || !slices.Equal(a.ProbeArgs, []string{"auth", "list"}) {
		t.Fatalf("probe = %q %v", a.ProbeCommand, a.ProbeArgs)
	}
	if a.LoginCmd() != "opencode auth login" || len(a.Logins) != 1 {
		t.Fatalf("login = %q methods=%+v", a.LoginCmd(), a.Logins)
	}
}

// The built-in Gemini CLI entry stays experimental and never tries browser
// OAuth sign-ins unattended: only gemini-api-key (with GEMINI_API_KEY set) is
// permitted, matching antigravity.
func TestBuiltinGeminiEntry(t *testing.T) {
	reg := plugins.Load(context.Background(), t.TempDir(), nil, nil, plugins.WithBuiltin(subscriptionagents.Manifest))
	a, ok := reg.Agent("gemini")
	if !ok {
		t.Fatal("no gemini agent")
	}
	if !a.Experimental {
		t.Fatal("gemini must stay experimental")
	}
	if len(a.AuthMethods) != 1 || a.AuthMethods[0].ID != "gemini-api-key" || a.AuthMethods[0].RequiresEnv != "GEMINI_API_KEY" {
		t.Fatalf("auth methods = %+v", a.AuthMethods)
	}
	for _, id := range []string{"oauth-personal", "oauth-business", "vertex-ai", "agent-platform", "terminal-login"} {
		if !slices.Contains(a.AuthSkip, id) {
			t.Errorf("auth.skip lacks %s", id)
		}
	}
}
