import assert from "node:assert/strict";
import test from "node:test";
import type { AgentLoginState, BridgeEvent, Provider } from "@octo/agent-client";
import { demoProviders } from "./providers";

const listOf = async (bridge: ReturnType<typeof demoProviders>): Promise<Provider[]> => (await bridge.listProviders()).providers;
/** `assert.rejects` check: an error whose message matches. */
const said = (re: RegExp) => (e: unknown) => e instanceof Error && re.test(e.message);
const ids = (list: readonly Provider[]) => list.filter((p) => p.kind === "agent").map((p) => p.id);

test("no accounts knob: agents with accounts take them, the others say why not, labels stay plain", async () => {
  const list = await listOf(demoProviders({ accounts: null, limit: null }));
  const claude = list.find((p) => p.id === "claude-code");
  assert.equal(claude?.label, "Claude Code");
  assert.equal(claude?.account_env, "CLAUDE_CONFIG_DIR");
  assert.equal(claude?.account_unsupported, undefined);
  assert.deepEqual(ids(list), ["claude-code", "codex", "copilot", "grok"]);
  const copilot = list.find((p) => p.id === "copilot");
  assert.ok(copilot?.account_unsupported);
  assert.ok((copilot.login_methods?.length ?? 0) > 0);
});

test("?accounts=all adds Codex · Second, logged out and owned, after Claude Code · Work", async () => {
  const list = await listOf(demoProviders({ accounts: "all", limit: null }));
  assert.deepEqual(ids(list).slice(0, 4), ["claude-code", "claude-code@work", "codex", "codex@second"]);
  const second = list.find((p) => p.id === "codex@second");
  assert.equal(second?.label, "Codex · Second");
  assert.equal(second?.state, "not_logged_in");
  assert.equal(second?.account_owned, true);
  assert.equal(second?.login_command, "CODEX_HOME=~/.codex-second codex login");
});

test("rename names an account or the agent's own login; the id stays", async () => {
  const demo = demoProviders({ accounts: "work", limit: null });
  const renamed = await demo.renameAgentAccount("claude-code@work", "Job");
  assert.equal(renamed?.id, "claude-code@work");
  assert.equal(renamed?.label, "Claude Code · Job");
  const def = await demo.renameAgentAccount("claude-code", "Personal");
  assert.equal(def?.label, "Claude Code · Personal");
  assert.equal(def?.account_default_label, "Personal");
  await assert.rejects(demo.renameAgentAccount("claude-code@nope", "X"), said(/no longer exists/));
  await assert.rejects(demo.renameAgentAccount("copilot", "X"), said(/more than one account/));
  await assert.rejects(demo.renameAgentAccount("claude-code", " "), said(/short name/));
});

test("remove deletes the folder only of an account Octo created", async () => {
  const demo = demoProviders({ accounts: "work", limit: null });
  await assert.rejects(demo.removeAgentAccount("claude-code", "work", { deleteFolder: true }), said(/did not create/));
  assert.ok((await listOf(demo)).some((p) => p.id === "claude-code@work"));
  await demo.addAgentAccount("claude-code", { label: "Blue", config_dir: "~/.claude-blue" });
  await demo.removeAgentAccount("claude-code", "blue", { deleteFolder: true });
  await demo.removeAgentAccount("claude-code", "work");
  assert.deepEqual(ids(await listOf(demo)).slice(0, 2), ["claude-code", "codex"]);
});

test("a demo login prints a link and a code, and turns ok after Enter", async () => {
  const demo = demoProviders({ accounts: "all", limit: null });
  const session = await demo.startAgentLogin("codex@second", { method: "device" });
  let text = "";
  session.onOutput((chunk) => (text += new TextDecoder().decode(chunk)));
  const states: AgentLoginState[] = [];
  let exited = false;
  session.onExit(() => (exited = true));
  session.onLogin((s) => states.push(s));
  assert.match(text, /https:\/\/auth\.openai\.com\/\S+/);
  assert.match(text, /one-time code: \S+/);
  assert.equal(session.command, "CODEX_HOME=~/.codex-second codex login");
  assert.deepEqual(states, []);
  await session.write("\r");
  assert.deepEqual(states, ["ok"]);
  assert.equal(exited, true);
  assert.equal((await listOf(demo)).find((p) => p.id === "codex@second")?.state, "ready");
  const late: AgentLoginState[] = [];
  session.onLogin((s) => late.push(s));
  assert.deepEqual(late, ["ok"]);
  await session.close();
});

test("a login for an entry the demo does not list is refused", async () => {
  const demo = demoProviders({ accounts: null, limit: null });
  await assert.rejects(demo.startAgentLogin("grok-unknown"), said(/no agent/));
  await assert.rejects(demo.startAgentLogin("claude-code@nope"), said(/no agent/));
});

test("?limit=<id> puts the limit on that account only, and says which orchestrator settings are limited", async () => {
  const demo = demoProviders({ accounts: "work", limit: "claude-code@work" });
  const list = await listOf(demo);
  assert.ok(list.find((p) => p.id === "claude-code@work")?.limit?.reached_at);
  assert.ok(Date.parse(list.find((p) => p.id === "claude-code@work")?.limit?.resets_at ?? "") > Date.now());
  assert.equal(list.find((p) => p.id === "claude-code")?.limit, undefined);
  assert.equal(demo.limited("acp:claude-code@work/opus")?.label, "Claude Code · Work");
  assert.equal(demo.limited("acp:claude-code/opus"), null);
  assert.equal(demo.limited("claude-sonnet-5-5"), null);
});

test("demoProviders includes opencode-api with live Zen/Go endpoint switching and opencode: usability check", async () => {
  const demo = demoProviders({ accounts: null, limit: null });
  const initial = (await demo.listProviders()).providers.find((p) => p.id === "opencode-api");
  assert.equal(initial?.kind, "api");
  assert.equal(initial?.state, "not_connected");
  assert.equal(initial?.flat_rate, false);
  assert.equal(demo.unusable({ orchestrator: "opencode:claude-sonnet-4-5" }).length, 1);

  const updated = await demo.putSettings({
    set: {
      OPENCODE_API_KEY: "sk-opencode-test-key",
      OPENCODE_BASE_URL: "https://opencode.ai/zen/go/v1",
      OPENCODE_SDK: "openai",
    },
  });
  assert.deepEqual(updated.restart_required, []);
  const ready = (await demo.listProviders()).providers.find((p) => p.id === "opencode-api");
  assert.equal(ready?.state, "ready");
  assert.equal(ready?.flat_rate, true);
  assert.equal(ready?.default_model, "glm-4.7");
  assert.deepEqual(demo.unusable({ orchestrator: "opencode:glm-4.7" }), []);
});

test("parseDemoFallback expands bare agent ids, preserves prefixes and models, dedupes, and caps at 4", async () => {
  const { parseDemoFallback } = await import("./providers");
  assert.deepEqual(parseDemoFallback(""), []);
  assert.deepEqual(parseDemoFallback("claude-code@work, codex@second, copilot, opencode:claude-sonnet-4-5, claude-sonnet-5-5"), [
    "acp:claude-code@work",
    "acp:codex@second",
    "acp:copilot",
    "opencode:claude-sonnet-4-5",
  ]);
  assert.deepEqual(parseDemoFallback("claude-code@work,acp:claude-code@work,fast"), ["acp:claude-code@work", "fast"]);
});

test("?fallback= activates copilot/opencode-api when named and preserves codex@second logged out in ?accounts=all", async () => {
  const mixed = demoProviders({ accounts: "all", fallback: "claude-code@work,codex@second,opencode:claude-sonnet-4-5" });
  const list = (await mixed.listProviders()).providers;
  assert.equal(list.find((p) => p.id === "claude-code@work")?.state, "ready");
  assert.equal(list.find((p) => p.id === "codex@second")?.state, "not_logged_in");
  const oc = list.find((p) => p.id === "opencode-api");
  assert.equal(oc?.state, "ready");
  assert.equal(oc?.flat_rate, false);

  const withCopilot = demoProviders({ fallback: "copilot" });
  assert.equal((await withCopilot.listProviders()).providers.find((p) => p.id === "copilot")?.state, "ready");
});

test("demo bridge continues turn with notice when usable fallback exists and reports details when exhausted", async () => {
  const { createDemoBridge } = await import("./bridge");

  const okBridge = createDemoBridge({ seed: "full", accounts: "work", limit: "claude-code", fallback: "claude-code@work" });
  const okProjects = await okBridge.listProjects();
  const okProj = okProjects.find((p) => p.name === "Release notes");
  assert.ok(okProj);
  const okDetails = await okBridge.getProject(okProj.id);
  assert.deepEqual(okDetails.models.limit_fallback, ["acp:claude-code@work"]);

  type TurnFinished = Extract<BridgeEvent, { type: "turn.finished" }>;
  const awaitTurn = async (runFn: () => Promise<unknown>, bridge: Awaited<ReturnType<typeof createDemoBridge>>, pid: string) => {
    const out: TurnFinished[] = [];
    await new Promise<void>((resolve, reject) => {
      const keepAlive = setInterval(() => undefined, 50);
      const deadline = setTimeout(() => {
        clearInterval(keepAlive);
        reject(new Error("timed out waiting for turn.finished"));
      }, 10_000);
      const unsub = bridge.subscribe(pid, {
        onOpen: () =>
          void runFn().catch((err: unknown) => {
            clearInterval(keepAlive);
            clearTimeout(deadline);
            unsub();
            reject(err instanceof Error ? err : new Error("turn failed"));
          }),
        onEvent: (ev) => {
          if (ev.type === "turn.finished") {
            out.push(ev);
            clearInterval(keepAlive);
            clearTimeout(deadline);
            unsub();
            resolve();
          }
        },
      });
    });
    return out;
  };

  const okEvents = await awaitTurn(() => okBridge.sendMessage(okProj.id, "please continue"), okBridge, okProj.id);
  const okNotice = okEvents[0]?.notice;
  assert.equal(okEvents[0]?.status, "completed");
  assert.match(okNotice?.message ?? "", /Claude Code reached its usage limit \(resets [^)]+\)\. Continued on Claude Code · Work\./);
  assert.match(okNotice?.hint ?? "", /When a limit is reached/);
  assert.equal((await okBridge.getProject(okProj.id)).models.orchestrator, "acp:claude-code/claude-opus-5-5");
  const agents = await okBridge.listAgents(okProj.id);
  assert.equal(agents.find((a) => a.parent_id === null)?.model, "acp:claude-code@work");

  const failBridge = createDemoBridge({ seed: "full", accounts: "all", limit: "claude-code", fallback: "codex@second" });
  const failProj = (await failBridge.listProjects()).find((p) => p.name === "Release notes");
  assert.ok(failProj);
  const failEvents = await awaitTurn(() => failBridge.sendMessage(failProj.id, "try anyway"), failBridge, failProj.id);
  assert.equal(failEvents[0]?.status, "failed");
  assert.equal(failEvents[0]?.action, "switch_account");
  assert.match(failEvents[0]?.details ?? "", /Fallback skipped: Codex · Second \(not logged in\)\./);
});
