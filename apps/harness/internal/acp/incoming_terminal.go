package acp

import (
	"context"
	"encoding/json"
)

// terminalRequest answers the agent's terminal/* requests (create, output, wait_for_exit, kill, release)
// through the run's handler when it implements TerminalHandler; otherwise the method is reported missing.
// pctx is the permission context (cancelled with the prompt); output, kill and release use the run context.
func terminalRequest(pctx context.Context, r *run, method string, params json.RawMessage) (any, *RPCError) {
	th, ok := r.h.(TerminalHandler)
	if !ok {
		return nil, &RPCError{Code: codeMethodMissing, Message: "method not found: " + method}
	}
	if method == methodTerminalCreate {
		var req TerminalCreateParams
		if err := json.Unmarshal(params, &req); err != nil {
			return nil, invalidParams(err)
		}
		tid, err := th.TerminalCreate(pctx, req)
		if err != nil {
			return nil, &RPCError{Code: codeServerError, Message: err.Error()}
		}
		return map[string]string{"terminalId": tid}, nil
	}
	var req TerminalIDParams
	if err := json.Unmarshal(params, &req); err != nil {
		return nil, invalidParams(err)
	}
	var (
		res any
		err error
	)
	switch method {
	case methodTerminalOutput:
		res, err = th.TerminalOutput(r.ctx, req)
	case methodTerminalWait:
		res, err = th.TerminalWaitForExit(pctx, req)
	case methodTerminalKill:
		res, err = struct{}{}, th.TerminalKill(r.ctx, req)
	case methodTerminalRelease:
		res, err = struct{}{}, th.TerminalRelease(r.ctx, req)
	default:
		return nil, &RPCError{Code: codeMethodMissing, Message: "method not found: " + method}
	}
	if err != nil {
		return nil, &RPCError{Code: codeServerError, Message: err.Error()}
	}
	return res, nil
}
