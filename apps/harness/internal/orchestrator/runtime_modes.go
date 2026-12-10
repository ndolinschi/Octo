package orchestrator

import (
	"strings"

	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
	"github.com/ndolinschi/Octo/apps/harness/internal/tools"
)

func (rt *runtime) resolveActiveMode() {
	if rt == nil || rt.o == nil {
		return
	}
	if spec, ok := rt.o.resolveMod(rt.mode); ok {
		rt.activeMod = spec
		rt.baseMode = spec.EffectiveBaseMode()
		if spec.Model != "" {
			rt.models.Orchestrator = rt.o.EffectiveOrchestrator(spec.Model)
		}
		return
	}
	rt.activeMod = nil
	rt.baseMode = rt.o.effectiveBaseMode(rt.mode)
}

func (rt *runtime) effectiveBaseMode() string {
	if rt.o != nil {
		return rt.o.effectiveBaseMode(rt.mode)
	}
	if rt.baseMode != "" {
		return rt.baseMode
	}
	return rt.mode
}

// applyCodeMode swaps the agent's registry for the single run_code tool and
// appends Code Mode's prompt section when the project has code mode on.
// Otherwise reg and systemPrompt are returned unchanged.
func (rt *runtime) applyCodeMode(a projectstore.Agent, reg *tools.Registry, systemPrompt string) (*tools.Registry, string, error) {
	if !rt.codeMode || rt.o.opts.CodeMode == nil {
		return reg, systemPrompt, nil
	}
	runCodeTool, promptSection, err := rt.o.opts.CodeMode.BuildRunCode(rt.buildCodeModeContext(a, reg))
	if err != nil {
		return nil, "", err
	}
	cmReg := tools.NewRegistry()
	if err := cmReg.Register(runCodeTool); err != nil {
		return nil, "", err
	}
	rt.wrapToolMiddleware(cmReg, a)
	if strings.TrimSpace(promptSection) != "" {
		systemPrompt = systemPrompt + "\n\n" + strings.TrimSpace(promptSection) + "\n"
	}
	return cmReg, systemPrompt, nil
}
