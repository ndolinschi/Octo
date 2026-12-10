package middleware

import "context"

// RunHTTPRequest executes HookHTTPRequest with typed input/output.
func (p *Pipeline) RunHTTPRequest(ctx context.Context, in HTTPRequestContext) (HTTPRequestContext, Result, error) {
	res, err := p.Run(ctx, HookHTTPRequest, in)
	return unwrapPayload(res.Payload, in), res, err
}

// RunHTTPResponse executes HookHTTPResponse with typed input/output.
func (p *Pipeline) RunHTTPResponse(ctx context.Context, in HTTPResponseContext) (HTTPResponseContext, Result, error) {
	res, err := p.Run(ctx, HookHTTPResponse, in)
	return unwrapPayload(res.Payload, in), res, err
}

// RunRPCRequest executes HookRPCRequest with typed input/output.
func (p *Pipeline) RunRPCRequest(ctx context.Context, in RPCContext) (RPCContext, Result, error) {
	res, err := p.Run(ctx, HookRPCRequest, in)
	return unwrapPayload(res.Payload, in), res, err
}

// RunRPCResponse executes HookRPCResponse with typed input/output.
func (p *Pipeline) RunRPCResponse(ctx context.Context, in RPCContext) (RPCContext, Result, error) {
	res, err := p.Run(ctx, HookRPCResponse, in)
	return unwrapPayload(res.Payload, in), res, err
}

// RunBeforeTurn executes HookBeforeTurn with typed input/output.
func (p *Pipeline) RunBeforeTurn(ctx context.Context, in TurnContext) (TurnContext, Result, error) {
	res, err := p.Run(ctx, HookBeforeTurn, in)
	out := unwrapPayload(res.Payload, in)
	if res.Action == ActionAbort && out.AbortReason == "" {
		out.AbortReason = res.Reason
	}
	return out, res, err
}

// RunAfterTurn executes HookAfterTurn with typed input/output.
func (p *Pipeline) RunAfterTurn(ctx context.Context, in AfterTurnContext) (AfterTurnContext, Result, error) {
	res, err := p.Run(ctx, HookAfterTurn, in)
	return unwrapPayload(res.Payload, in), res, err
}

// RunBeforeToolCall executes HookBeforeToolCall with typed input/output.
func (p *Pipeline) RunBeforeToolCall(ctx context.Context, in ToolCallContext) (ToolCallContext, Result, error) {
	res, err := p.Run(ctx, HookBeforeToolCall, in)
	out := unwrapPayload(res.Payload, in)
	if res.Action == ActionAbort && out.DenyReason == "" {
		out.DenyReason = res.Reason
	}
	if res.Action == ActionShortCircuit && out.Result == nil && out.DenyReason == "" {
		out.DenyReason = res.Reason
	}
	return out, res, err
}

// RunAfterToolCall executes HookAfterToolCall with typed input/output.
func (p *Pipeline) RunAfterToolCall(ctx context.Context, in AfterToolCallContext) (AfterToolCallContext, Result, error) {
	res, err := p.Run(ctx, HookAfterToolCall, in)
	return unwrapPayload(res.Payload, in), res, err
}

func unwrapPayload[T any](v any, fallback T) T {
	switch typed := v.(type) {
	case T:
		return typed
	case *T:
		if typed != nil {
			return *typed
		}
	}
	return fallback
}
