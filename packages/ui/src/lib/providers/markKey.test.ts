import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { markKeyOf } from "./markKey";

test("a provider id gets that provider's own mark", () => {
  assert.equal(markKeyOf("claude-code"), "claude-code");
  assert.equal(markKeyOf("api"), "anthropic");
  assert.equal(markKeyOf("opencode-api"), "opencode");
  assert.equal(markKeyOf("opencode:claude-sonnet-4-5"), "opencode");
  assert.equal(markKeyOf("opencode:gpt-5.2-codex"), "opencode");
  assert.equal(markKeyOf("opencode:"), null);
  assert.equal(markKeyOf("opencode:   "), null);
  assert.equal(markKeyOf("codex"), "codex");
  assert.equal(markKeyOf("copilot"), "copilot");
  assert.equal(markKeyOf("ollama"), "ollama");
  assert.equal(markKeyOf("ollama:qwen2.5-coder:3b"), "ollama");
  assert.equal(markKeyOf("ollama:"), null);
});

test("ollama mark asset exists as a clean monochrome SVG", () => {
  const svg = readFileSync(new URL("../../assets/providers/ollama.svg", import.meta.url), "utf8");
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="[^"]+" fill-rule="evenodd"><path d="[^"]+"\/>/);
});

test("a model id gets its vendor's mark", () => {
  assert.equal(markKeyOf("claude-sonnet-5-5"), "claude");
  assert.equal(markKeyOf("gpt-5.1"), "openai");
  assert.equal(markKeyOf("o3-mini"), "openai");
  assert.equal(markKeyOf("openai/gpt-5-mini"), "openai");
  assert.equal(markKeyOf("deepseek/deepseek-v4.1-flash"), "deepseek");
  assert.equal(markKeyOf("meta-llama/llama-4"), "meta");
  assert.equal(markKeyOf("moonshotai/kimi-k3"), "kimi");
  assert.equal(markKeyOf("z-ai/glm-5"), "zhipu");
  assert.equal(markKeyOf("qwen3-coder"), "qwen");
  assert.equal(markKeyOf("Gemini-3-pro"), "gemini");
});

test("acp references get the agent mark, else fall back to the embedded model mark", () => {
  assert.equal(markKeyOf("acp:copilot"), "copilot");
  assert.equal(markKeyOf("acp:copilot/claude-sonnet-5"), "copilot");
  assert.equal(markKeyOf("acp:claude-code"), "claude-code");
  assert.equal(markKeyOf("acp:codex/gpt-5"), "codex");
  assert.equal(markKeyOf("acp:custom/claude-sonnet-5"), "claude");
  assert.equal(markKeyOf("acp:custom/unknown"), null);
  assert.equal(markKeyOf("acp:"), null);
});

test("ids with no vendor mark, and our own router, have none", () => {
  assert.equal(markKeyOf("router"), null);
  assert.equal(markKeyOf("factory-droid"), null);
  assert.equal(markKeyOf("oh-my-pi"), null);
  assert.equal(markKeyOf("copilot-model-1"), null);
  assert.equal(markKeyOf("opus"), null);
  assert.equal(markKeyOf(""), null);
  assert.equal(markKeyOf("o"), null);
});

test("an account of an agent has the agent's mark", () => {
  assert.equal(markKeyOf("claude-code@work"), "claude-code");
  assert.equal(markKeyOf("acp:claude-code@work/opus"), "claude-code");
  assert.equal(markKeyOf("acp:codex@personal"), "codex");
});

test("an account's model keeps the agent's mark", () => {
  assert.equal(markKeyOf("acp:codex@second/gpt-5"), "codex");
});
