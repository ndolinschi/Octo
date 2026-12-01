package orchestrator

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/acp"
)

// setModeSpy stands in for acp.Client.SetMode.
type setModeSpy struct {
	err   error
	calls []string
}

func (s *setModeSpy) set(_ context.Context, sessionID, modeID string) error {
	s.calls = append(s.calls, sessionID+"="+modeID)
	return s.err
}

func TestSecureJudgeModeFailsClosed(t *testing.T) {
	bypassAndDefault := []acp.SessionMode{{ID: "bypassPermissions", Name: "Bypass"}, {ID: "default", Name: "Default"}}
	withAsk := []acp.SessionMode{{ID: "default", Name: "Default"}, {ID: "ask", Name: "Ask"}}
	refused := errors.New("acp session/set_mode: unknown mode")
	for _, tc := range []struct {
		name      string
		modes     []acp.SessionMode
		current   string
		setErr    error
		wantCalls []string
		wantErr   string // "" = the judge runs
	}{
		{name: "self-approving, switch works", modes: bypassAndDefault, current: "bypassPermissions", wantCalls: []string{"s1=default"}},
		{name: "self-approving, switch fails", modes: bypassAndDefault, current: "bypassPermissions", setErr: refused,
			wantCalls: []string{"s1=default"}, wantErr: `could not leave the self-approving mode "bypassPermissions"`},
		{name: "self-approving, nothing to switch to", modes: []acp.SessionMode{{ID: "yolo", Name: "YOLO"}}, current: "yolo",
			wantErr: `started in the self-approving mode "yolo"`},
		{name: "self-approving, no modes advertised", current: "auto", wantErr: `started in the self-approving mode "auto"`},
		{name: "asking mode, switch to ask works", modes: withAsk, current: "default", wantCalls: []string{"s1=ask"}},
		{name: "asking mode, switch fails: still runs", modes: withAsk, current: "default", setErr: refused, wantCalls: []string{"s1=ask"}},
		{name: "already in ask", modes: withAsk, current: "ask"},
		{name: "no modes at all", current: ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			spy := &setModeSpy{err: tc.setErr}
			err := secureJudgeMode(context.Background(), spy.set, "s1", tc.modes, tc.current)
			if strings.Join(spy.calls, ",") != strings.Join(tc.wantCalls, ",") {
				t.Fatalf("set_mode calls = %v, want %v", spy.calls, tc.wantCalls)
			}
			switch {
			case tc.wantErr == "" && err != nil:
				t.Fatalf("err = %v, want the judge to run", err)
			case tc.wantErr != "" && (err == nil || !strings.Contains(err.Error(), tc.wantErr)):
				t.Fatalf("err = %v, want %q", err, tc.wantErr)
			case tc.setErr != nil && tc.wantErr != "" && !errors.Is(err, tc.setErr):
				t.Fatalf("err = %v does not wrap the set_mode error", err)
			}
		})
	}
}

// The judge's handler refuses every permission request and every file access.
func TestJudgeACPHandlerDeniesEverything(t *testing.T) {
	h := &judgeACPHandler{}
	ctx := context.Background()
	opts := func(kinds ...acp.OptionKind) acp.PermissionRequest {
		req := acp.PermissionRequest{SessionID: "s1", ToolCall: acp.ToolCallUpdate{ID: "t1"}}
		for i, k := range kinds {
			req.Options = append(req.Options, acp.PermissionOption{ID: "o" + string(rune('0'+i)), Name: string(k), Kind: k})
		}
		return req
	}
	for _, tc := range []struct {
		name string
		req  acp.PermissionRequest
		want string
	}{
		{"reject once preferred", opts(acp.AllowAlways, acp.AllowOnce, acp.RejectAlways, acp.RejectOnce), "o3"},
		{"reject always when no reject once", opts(acp.AllowOnce, acp.RejectAlways), "o1"},
		{"only allow options: cancelled", opts(acp.AllowOnce, acp.AllowAlways), ""},
		{"no options: cancelled", opts(), ""},
	} {
		if got := h.RequestPermission(ctx, tc.req); got != tc.want {
			t.Errorf("%s: RequestPermission = %q, want %q", tc.name, got, tc.want)
		}
	}
	if got, err := h.ReadTextFile(ctx, acp.ReadTextFileParams{}); err == nil || got != "" || !strings.Contains(err.Error(), "refused") {
		t.Errorf("ReadTextFile = %q, %v; want a refusal", got, err)
	}
	if err := h.WriteTextFile(ctx, acp.WriteTextFileParams{}); err == nil || !strings.Contains(err.Error(), "refused") {
		t.Errorf("WriteTextFile = %v; want a refusal", err)
	}
	// Tool events are ignored rather than acted on.
	h.ToolCall(ctx, acp.ToolCall{ID: "t1"})
	h.ToolCallUpdate(ctx, acp.ToolCallUpdate{ID: "t1"})
	h.Usage(ctx, acp.Usage{})
}
