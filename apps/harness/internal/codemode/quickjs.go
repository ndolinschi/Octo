package codemode

import (
	"context"
	"errors"
	"fmt"
	"time"

	"modernc.org/quickjs"
)

// QuickJSEngine executes TypeScript/JavaScript snippets inside a fresh,
// capability-isolated modernc.org/quickjs VM with hard memory, stack, CPU/wall
// timeout, call-count, and output caps.
type QuickJSEngine struct{}

// NewQuickJSEngine returns a pure-Go QuickJS sandbox engine.
func NewQuickJSEngine() *QuickJSEngine { return &QuickJSEngine{} }

// Run compiles req.Code from TypeScript to ES2022 JavaScript and executes it
// inside a newly created QuickJS VM with zero ambient host APIs.
func (e *QuickJSEngine) Run(ctx context.Context, req ExecRequest) (ExecResult, error) {
	lim := req.Limits.Resolved()
	if len(req.Code) > lim.MaxSourceBytes {
		return ExecResult{}, fmt.Errorf("%w: %d bytes (max %d)", ErrSourceTooLarge, len(req.Code), lim.MaxSourceBytes)
	}
	if err := ctx.Err(); err != nil {
		return ExecResult{}, err
	}

	jsCode, err := TranspileTS(req.Code)
	if err != nil {
		return ExecResult{}, err
	}

	timeout := lim.Timeout
	if req.Timeout > 0 {
		timeout = min(req.Timeout, lim.MaxTimeout)
	}
	execCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	deadline := time.Now().Add(timeout)

	vm, err := quickjs.NewVM()
	if err != nil {
		return ExecResult{}, fmt.Errorf("%w: init vm: %v", ErrRuntime, err)
	}
	defer vm.Close()

	// Hard sandbox limits; never register StdAddHelpers or any module loader.
	vm.SetMemoryLimit(lim.MemoryBytes)
	vm.SetMaxStackSize(lim.MaxStackSlots)
	vm.SetCanBlock(false)
	_ = vm.SetEvalTimeout(timeout)

	stopIntr := context.AfterFunc(execCtx, vm.Interrupt)
	defer stopIntr()

	plan := buildBindingPlan(req.Builtins, req.Plugins)
	st := &execState{
		ctx:      execCtx,
		vm:       vm,
		lim:      lim,
		plan:     plan,
		invoker:  req.Invoker,
		recorder: newCallRecorder(lim),
	}

	if err := vm.RegisterHostFunc("__octo_call", st.hostCall); err != nil {
		return ExecResult{}, fmt.Errorf("%w: register call bridge: %v", ErrRuntime, err)
	}
	if err := vm.RegisterHostFunc("__octo_log", st.hostLog); err != nil {
		return ExecResult{}, fmt.Errorf("%w: register log bridge: %v", ErrRuntime, err)
	}
	if _, err := vm.Eval(plan.bootstrap, quickjs.EvalGlobal); err != nil {
		return ExecResult{}, st.classifyErr(err, ctx, execCtx, timeout)
	}

	rem := time.Until(deadline)
	if rem <= 0 {
		return st.result(""), fmt.Errorf("%w (after %s)", ErrTimeout, timeout)
	}
	_ = vm.SetEvalTimeout(rem)

	prom, evalErr := vm.EvalValue(jsCode, quickjs.EvalGlobal)
	if evalErr != nil {
		return st.result(""), st.classifyErr(evalErr, ctx, execCtx, timeout)
	}
	defer prom.Free()

	var (
		settled   bool
		fulfilled bool
		retVal    string
		rejMsg    string
	)
	chained, thenErr := prom.Then(
		func(v quickjs.Value) {
			settled = true
			fulfilled = true
			retVal = serializeReturnValue(v, lim.MaxOutputBytes)
		},
		func(v quickjs.Value) {
			settled = true
			fulfilled = false
			rejMsg = formatRejectedValue(v)
		},
	)
	if thenErr != nil {
		return st.result(""), st.classifyErr(thenErr, ctx, execCtx, timeout)
	}
	defer chained.Free()

	if err := st.drainPending(deadline); err != nil {
		return st.result(""), st.classifyErr(err, ctx, execCtx, timeout)
	}
	if st.fatalErr != nil {
		return st.result(""), st.fatalErr
	}
	if err := ctx.Err(); err != nil {
		return st.result(""), err
	}
	if errors.Is(execCtx.Err(), context.DeadlineExceeded) {
		return st.result(""), fmt.Errorf("%w (after %s)", ErrTimeout, timeout)
	}
	if !settled {
		return st.result(""), fmt.Errorf("%w: snippet returned an unsettled Promise", ErrRuntime)
	}
	if !fulfilled {
		if st.limitErr != nil {
			return st.result(""), st.limitErr
		}
		return st.result(""), classifyRejectedMessage(rejMsg, timeout)
	}
	return st.result(retVal), nil
}
