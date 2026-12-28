import type { Provider } from "@octo/agent-client";
import { useState } from "react";
import { cn } from "../../../lib/cn";
import { errorMessage } from "../../../lib/format";
import { OPENCODE_API_PROVIDER, isReady, plainReason, providerStateText, reasonLine, recheckAgent, stateText, stateTone } from "../../../lib/providers";
import { useAppBridge } from "../../../state/app";
import { Button } from "../../primitives/Button";
import { Notice } from "../../primitives/Notice";
import { ProviderMark } from "../../primitives/ProviderMark";
import { AgentSteps, KeySteps, OllamaSteps } from "./ConnectSteps";
import { ToneDot } from "./ProviderRows";

/** What a provider needs, in one sentence (decision 53): the one source for the connect screen and the connect sheet. */
export function describe(p: Provider): string {
  if (p.state === "not_supported") return plainReason(p);
  if (isReady(p)) {
    if (p.kind === "agent") return "Ready. Choose it, or one of its models, from the model menu.";
    if (p.kind === "ollama") return "Connected locally. Used for editor completions; projects still need a coding agent, an API key, or the router.";
    return "Connected.";
  }
  if (p.kind === "agent")
    return p.state === "not_installed"
      ? /too old/i.test(p.reason)
        ? "Installed, but too old for Octo. Update it, then check again."
        : "Not installed on this computer. Install it and log in once in a terminal, then check again."
      : "Installed, but not logged in. Log in once in a terminal, then check again.";
  if (p.kind === "ollama") return reasonLine(p) || "Run models locally through Ollama. Start Ollama on this computer, then check again.";
  if (p.kind === "api") {
    return p.id === OPENCODE_API_PROVIDER
      ? "Use models from OpenCode Zen or OpenCode Go with your own OpenCode API key."
      : "Bill per token with your own Anthropic API key.";
  }
  return "Use the Octo router: one provider key (for example OpenRouter) gives you many models.";
}

/**
 * Decision 91b: the detail beside (below, under the floor) the providers list on the connect screen. Mark, name and state;
 * one sentence; the steps (commands to copy, or the key form); and the ONE action: "Check again" for an agent, the key
 * form's own save for the API and the router. No buttons in the list and no second button row.
 */
export function ConnectDetail({ provider: p, framed = true }: { provider: Provider; framed?: boolean }) {
  const bridge = useAppBridge();
  const [state, setState] = useState<{ kind: "idle" | "running" | "done" } | { kind: "failed"; message: string }>({ kind: "idle" });
  const check = () => {
    setState({ kind: "running" });
    recheckAgent(bridge, p.id).then(
      () => setState({ kind: "done" }),
      (e: unknown) => setState({ kind: "failed", message: errorMessage(e).replace(/\.$/, "") }),
    );
  };
  const canRecheck = (p.kind === "agent" || p.kind === "ollama") && p.state !== "not_supported" && !isReady(p);
  return (
    <div data-connect-detail className={cn("flex min-w-0 flex-1 flex-col gap-4 p-card", framed && "rounded-xl border border-panel-edge bg-panel shadow-panel")}>
      <div className="flex min-w-0 items-center gap-3">
        <ProviderMark id={p.id} label={p.label} size={20} className="text-fg-2" />
        <h2 className="min-w-0 flex-1 truncate text-title text-fg">{p.label}</h2>
        <span className="flex shrink-0 items-center gap-2 text-sm text-fg-3">
          <ToneDot tone={stateTone(p)} />
          {providerStateText(p)}
        </span>
      </div>
      <p className="text-sm text-fg-2">{describe(p)}</p>
      {p.kind === "agent" ? <AgentSteps provider={p} /> : p.kind === "ollama" ? <OllamaSteps provider={p} /> : <KeySteps provider={p} upstream={false} />}
      {canRecheck && (
        <div className="flex flex-col gap-2">
          <div>
            <Button variant="primary" loading={state.kind === "running"} onClick={check}>
              {state.kind === "running" ? "Checking…" : "Check again"}
            </Button>
          </div>
          {state.kind === "failed" && (
            <Notice tone="error" action={undefined}>
              Could not check: {state.message}. Check that Octo&apos;s local service is running.
            </Notice>
          )}
          {state.kind === "done" && !isReady(p) && <Notice tone="warn">Still {stateText(p.state).toLowerCase()}.</Notice>}
        </div>
      )}
    </div>
  );
}
