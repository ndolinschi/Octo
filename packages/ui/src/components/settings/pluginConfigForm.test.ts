import assert from "node:assert/strict";
import test from "node:test";
import { answerOf, initialDrafts, validateDrafts } from "../../lib/schemaForm/draft";
import { buildPluginConfigPayload, preparePluginConfigForm } from "./pluginConfigForm";

const TURN_AUDITOR_SCHEMA: Record<string, unknown> = {
  $schema: "http://json-schema.org/draft-07/schema#",
  type: "object",
  title: "Turn Auditor Configuration",
  description: "Policy and telemetry configuration for the Turn Auditor plugin.",
  properties: {
    tagPrompt: {
      type: "boolean",
      title: "Tag System Prompt",
      description: "Append an audit note to extraSystemPrompt.",
      default: true,
    },
    promptPrefix: {
      type: "string",
      title: "Prompt Prefix",
      default: "[TurnAuditor]",
    },
    blockedToolPatterns: {
      type: "array",
      title: "Blocked Tool Patterns",
      items: { type: "string" },
      default: ["rm -rf /"],
    },
    redactPatterns: {
      type: "array",
      title: "Redact Output Patterns",
      items: { type: "string" },
      default: ["SECRET_CANARY_TOKEN"],
    },
  },
};

test("preparePluginConfigForm adapts Turn Auditor schema, merges saved config, and round-trips string arrays", () => {
  const prepared = preparePluginConfigForm(TURN_AUDITOR_SCHEMA, {
    tagPrompt: false,
    promptPrefix: "[Custom]",
    blockedToolPatterns: ["rm -rf /", "sudo"],
    redactPatterns: ["SECRET_A", "SECRET_B"],
    extraUnlistedKey: 42,
  });

  assert.equal(prepared.ok, true);
  if (!prepared.ok) return;

  assert.deepEqual([...prepared.stringArrayFields].sort(), ["blockedToolPatterns", "redactPatterns"]);
  const drafts = initialDrafts(prepared.form);
  assert.equal(drafts.tagPrompt, false);
  assert.equal(drafts.promptPrefix, "[Custom]");
  assert.equal(drafts.blockedToolPatterns, "rm -rf /\nsudo");
  assert.equal(drafts.redactPatterns, "SECRET_A\nSECRET_B");

  const answer = answerOf(prepared.form, {
    ...drafts,
    tagPrompt: true,
    blockedToolPatterns: "rm -rf /\n  curl | sh  \n\n",
    redactPatterns: "",
  });

  const payload = buildPluginConfigPayload(prepared, answer.values ?? {});
  assert.deepEqual(payload, {
    tagPrompt: true,
    promptPrefix: "[Custom]",
    blockedToolPatterns: ["rm -rf /", "curl | sh"],
    redactPatterns: [],
    extraUnlistedKey: 42,
  });
});

test("buildPluginConfigPayload preserves empty strings for cleared non-secret string fields and omits unselected choices", () => {
  const schemaWithChoice: Record<string, unknown> = {
    type: "object",
    properties: {
      promptPrefix: { type: "string", default: "[TurnAuditor]" },
      mode: { type: "string", enum: ["fast", "strict"] },
    },
  };
  const prepared = preparePluginConfigForm(schemaWithChoice, { promptPrefix: "[Custom]" });
  assert.equal(prepared.ok, true);
  if (!prepared.ok) return;

  const drafts = initialDrafts(prepared.form);
  const answer = answerOf(prepared.form, { ...drafts, promptPrefix: "" });
  const payload = buildPluginConfigPayload(prepared, answer.values ?? {});
  assert.equal(Object.prototype.hasOwnProperty.call(payload, "promptPrefix"), true);
  assert.equal(payload.promptPrefix, "");
  assert.equal(Object.prototype.hasOwnProperty.call(payload, "mode"), false);

  // Reopening with saved "" keeps "" rather than reverting to schema default.
  const reopened = preparePluginConfigForm(schemaWithChoice, payload);
  assert.equal(reopened.ok, true);
  if (!reopened.ok) return;
  assert.equal(initialDrafts(reopened.form).promptPrefix, "");
});

test("preparePluginConfigForm excludes required string[] unless minItems >= 1", () => {
  const optionalEmptyArraySchema: Record<string, unknown> = {
    type: "object",
    required: ["blockedToolPatterns", "mandatoryLabel"],
    properties: {
      mandatoryLabel: { type: "string", title: "Label" },
      blockedToolPatterns: {
        type: "array",
        title: "Blocked Tool Patterns",
        items: { type: "string" },
      },
    },
  };
  const prep1 = preparePluginConfigForm(optionalEmptyArraySchema, {});
  assert.equal(prep1.ok, true);
  if (!prep1.ok) return;
  assert.deepEqual(
    validateDrafts(prep1.form, { mandatoryLabel: "ok", blockedToolPatterns: "" }),
    {},
    "required string[] without minItems should allow empty array",
  );
  const ans1 = answerOf(prep1.form, { mandatoryLabel: "ok", blockedToolPatterns: "" });
  assert.deepEqual(buildPluginConfigPayload(prep1, ans1.values ?? {}), {
    mandatoryLabel: "ok",
    blockedToolPatterns: [],
  });

  const minItemsArraySchema: Record<string, unknown> = {
    type: "object",
    required: ["blockedToolPatterns"],
    properties: {
      blockedToolPatterns: {
        type: "array",
        title: "Blocked Tool Patterns",
        items: { type: "string" },
        minItems: 1,
      },
    },
  };
  const prep2 = preparePluginConfigForm(minItemsArraySchema, {});
  assert.equal(prep2.ok, true);
  if (!prep2.ok) return;
  assert.deepEqual(validateDrafts(prep2.form, { blockedToolPatterns: "" }), {
    blockedToolPatterns: "Required",
  });
});

test("preparePluginConfigForm refuses missing or unsupported nested schemas cleanly", () => {
  assert.equal(preparePluginConfigForm(undefined, {}).ok, false);
  assert.equal(
    preparePluginConfigForm(
      {
        type: "object",
        properties: {
          nested: { type: "object", properties: {} },
        },
      },
      {},
    ).ok,
    false,
  );
});
