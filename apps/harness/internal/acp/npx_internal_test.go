package acp

import "testing"

func TestNPXPackageKey(t *testing.T) {
	tests := []struct {
		name    string
		command string
		args    []string
		wantKey string
		wantOK  bool
	}{
		{
			name:    "claude-agent-acp",
			command: "npx",
			args:    []string{"-y", "@agentclientprotocol/claude-agent-acp"},
			wantKey: "@agentclientprotocol/claude-agent-acp",
			wantOK:  true,
		},
		{
			name:    "absolute path codex-acp",
			command: "/opt/homebrew/bin/npx",
			args:    []string{"--yes", "@agentclientprotocol/codex-acp"},
			wantKey: "@agentclientprotocol/codex-acp",
			wantOK:  true,
		},
		{
			name:    "package flag -p with bin arg",
			command: "npx",
			args:    []string{"-y", "-p", "@agentclientprotocol/claude-agent-acp", "claude-agent-acp"},
			wantKey: "@agentclientprotocol/claude-agent-acp",
			wantOK:  true,
		},
		{
			name:    "package flag --package=",
			command: "npx.cmd",
			args:    []string{"--yes", "--package=@agentclientprotocol/claude-agent-acp", "claude-agent-acp"},
			wantKey: "@agentclientprotocol/claude-agent-acp",
			wantOK:  true,
		},
		{
			name:    "value flag before package",
			command: "npx",
			args:    []string{"--cache", "/tmp/npm-cache", "-y", "pi-acp", "--stdio"},
			wantKey: "pi-acp",
			wantOK:  true,
		},
		{
			name:    "double dash before package",
			command: "npx",
			args:    []string{"-y", "--", "@agentclientprotocol/claude-agent-acp"},
			wantKey: "@agentclientprotocol/claude-agent-acp",
			wantOK:  true,
		},
		{
			name:    "non-npx binary",
			command: "claude-agent-acp",
			args:    []string{"-y", "@agentclientprotocol/claude-agent-acp"},
			wantKey: "",
			wantOK:  false,
		},
		{
			name:    "npx without package",
			command: "npx",
			args:    []string{"-y", "--"},
			wantKey: "",
			wantOK:  false,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := npxPackageKey(tc.command, tc.args)
			if ok != tc.wantOK || got != tc.wantKey {
				t.Fatalf("npxPackageKey(%q, %v) = (%q, %v), want (%q, %v)", tc.command, tc.args, got, ok, tc.wantKey, tc.wantOK)
			}
		})
	}
}
