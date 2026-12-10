package fakeacp

import (
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
)

// Markers for ACP hook interception, terminal/*, mode updates, and usage testing.
const (
	// MarkerFSRead ("[fsread:<relpath>]") calls fs/read_text_file and reports content or error.
	MarkerFSRead = "[fsread:"
	// MarkerFSWritePath ("[fswrite-path:<relpath>|<content>]") calls fs/write_text_file on relpath.
	MarkerFSWritePath = "[fswrite-path:"
	// MarkerTerminal ("[term:<cmd>]") runs command via terminal/create -> wait_for_exit -> output -> release.
	MarkerTerminal = "[term:"
	// MarkerEmitMode ("[emit-mode:<modeId>]") emits a current_mode_update notification mid-turn.
	MarkerEmitMode = "[emit-mode:"
	// MarkerNativeTool ("[native-tool:<kind>|<title>|<output>]") emits a tool_call + terminal tool_call_update.
	MarkerNativeTool = "[native-tool:"
	// MarkerNoUsage ("[no-usage]") returns a minimal text reply with zero usage_update notifications.
	MarkerNoUsage = "[no-usage]"
)

func extractMarkerArg(request, prefix string) (string, bool) {
	i := strings.Index(request, prefix)
	if i < 0 {
		return "", false
	}
	rest := request[i+len(prefix):]
	arg, _, ok := strings.Cut(rest, "]")
	if !ok {
		return "", false
	}
	return arg, true
}

func (a *agent) runHookMarkers(ctx context.Context, cwd, request string) (string, bool) {
	if strings.Contains(request, MarkerNoUsage) {
		a.say("no-usage reply")
		return "end_turn", true
	}
	if modeID, ok := extractMarkerArg(request, MarkerEmitMode); ok {
		a.mu.Lock()
		a.mode = modeID
		a.mu.Unlock()
		a.update(map[string]any{
			"sessionUpdate": "current_mode_update",
			"currentModeId": modeID,
		})
		a.say("emitted-mode=" + modeID)
		return "end_turn", true
	}
	if rel, ok := extractMarkerArg(request, MarkerFSRead); ok {
		target := rel
		if !filepath.IsAbs(target) {
			target = filepath.Join(cwd, filepath.FromSlash(rel))
		}
		res, rpcErr, err := a.call(ctx, "fs/read_text_file", map[string]any{
			"sessionId": a.sid(),
			"path":      target,
		})
		switch {
		case err != nil:
			return "cancelled", true
		case rpcErr != nil:
			a.say("fsread refused: " + rpcErr.Message)
		default:
			var out struct {
				Content string `json:"content"`
			}
			_ = json.Unmarshal(res, &out)
			a.say("fsread ok: " + out.Content)
		}
		return "end_turn", true
	}
	if spec, ok := extractMarkerArg(request, MarkerFSWritePath); ok {
		rel, content, _ := strings.Cut(spec, "|")
		target := rel
		if !filepath.IsAbs(target) {
			target = filepath.Join(cwd, filepath.FromSlash(rel))
		}
		_, rpcErr, err := a.call(ctx, "fs/write_text_file", map[string]any{
			"sessionId": a.sid(),
			"path":      target,
			"content":   content,
		})
		switch {
		case err != nil:
			return "cancelled", true
		case rpcErr != nil:
			a.say("fswrite refused: " + rpcErr.Message)
		default:
			a.say("fswrite ok")
		}
		return "end_turn", true
	}
	if cmdStr, ok := extractMarkerArg(request, MarkerTerminal); ok {
		return a.runTerminalMarker(ctx, cwd, cmdStr), true
	}
	if spec, ok := extractMarkerArg(request, MarkerNativeTool); ok {
		parts := strings.SplitN(spec, "|", 3)
		kind, title, output := "read", "Native read", ""
		if len(parts) > 0 && parts[0] != "" {
			kind = parts[0]
		}
		if len(parts) > 1 && parts[1] != "" {
			title = parts[1]
		}
		if len(parts) > 2 {
			output = parts[2]
		}
		a.toolCall("call-native-1", title, kind, "in_progress", filepath.Join(cwd, "README.md"))
		a.toolUpdate("call-native-1", "completed", textContent(output))
		a.say("native-tool done")
		return "end_turn", true
	}
	return "", false
}

func (a *agent) runTerminalMarker(ctx context.Context, cwd, cmdStr string) string {
	res, rpcErr, err := a.call(ctx, "terminal/create", map[string]any{
		"sessionId": a.sid(),
		"command":   "sh",
		"args":      []string{"-c", cmdStr},
		"cwd":       cwd,
	})
	if err != nil {
		return "cancelled"
	}
	if rpcErr != nil {
		a.say("term refused: " + rpcErr.Message)
		return "end_turn"
	}
	var created struct {
		TerminalID string `json:"terminalId"`
	}
	if err := json.Unmarshal(res, &created); err != nil || created.TerminalID == "" {
		a.say("term invalid create response")
		return "end_turn"
	}
	defer func() {
		_, _, _ = a.call(ctx, "terminal/release", map[string]any{
			"sessionId":  a.sid(),
			"terminalId": created.TerminalID,
		})
	}()
	waitRes, waitRPCErr, waitErr := a.call(ctx, "terminal/wait_for_exit", map[string]any{
		"sessionId":  a.sid(),
		"terminalId": created.TerminalID,
	})
	if waitErr != nil {
		return "cancelled"
	}
	if waitRPCErr != nil {
		a.say("term wait error: " + waitRPCErr.Message)
		return "end_turn"
	}
	var exit struct {
		ExitCode *int   `json:"exitCode"`
		Signal   string `json:"signal"`
	}
	_ = json.Unmarshal(waitRes, &exit)
	outRes, outRPCErr, outErr := a.call(ctx, "terminal/output", map[string]any{
		"sessionId":  a.sid(),
		"terminalId": created.TerminalID,
	})
	if outErr != nil {
		return "cancelled"
	}
	if outRPCErr != nil {
		a.say("term output error: " + outRPCErr.Message)
		return "end_turn"
	}
	var termOut struct {
		Output string `json:"output"`
	}
	_ = json.Unmarshal(outRes, &termOut)
	code := -1
	if exit.ExitCode != nil {
		code = *exit.ExitCode
	}
	a.say(fmt.Sprintf("term exit=%d output=%s", code, strings.TrimSpace(termOut.Output)))
	return "end_turn"
}
