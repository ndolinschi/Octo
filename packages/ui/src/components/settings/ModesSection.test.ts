import type { Bridge, ModeToolPolicy } from "@octo/agent-client";
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppContextProvider } from "../../state/app";
import { policyToRuleRows, ruleRowsToPolicy, slugifyModId, summarizeToolPolicy, validateModDraft } from "./modDraft";
import { ModesSection } from "./ModesSection";

test("ModEditorDialog helpers convert policy rules cleanly and validate drafts", () => {
  assert.equal(slugifyModId("Docs Writer!"), "docs-writer");
  assert.equal(slugifyModId("  Test_Fixer 2  "), "test_fixer-2");

  const policy: ModeToolPolicy = {
    allow: [{ toolKind: "read" }, { toolKind: "edit", paths: ["*.md", "docs/**"] }],
    ask: [{ toolKind: "fetch", reason: "Check URLs" }],
    deny: [{ toolKind: "exec" }],
  };
  const rows = policyToRuleRows(policy);
  assert.equal(rows.length, 4);
  assert.equal(rows[1]?.paths, "*.md, docs/**");
  assert.deepEqual(ruleRowsToPolicy(rows), policy);
  assert.equal(ruleRowsToPolicy([]), undefined);

  assert.deepEqual(summarizeToolPolicy(policy), ["2 allow", "1 ask", "1 deny", "*.md, docs/**"]);

  assert.equal(validateModDraft({ id: "reviewer", name: "Reviewer", baseMode: "plan" }), null);
  assert.match(validateModDraft({ id: "Bad ID", name: "Bad", baseMode: "default" }) ?? "", /lowercase/i);
  assert.match(validateModDraft({ id: "reviewer", name: "   ", baseMode: "default" }) ?? "", /name/i);
});

test("ModesSection renders built-in modes, local mods section, and plugin mods section", () => {
  const bridge: Partial<Bridge> = {
    modes: {
      list: async () => ({ modes: [], pluginModes: [] }),
      create: async (s) => s,
      update: async (_id, s) => s,
      remove: async (id) => ({ deleted: true, id }),
      exportZip: async (id) => ({ data: new ArrayBuffer(0), filename: `${id}.zip`, type: "application/zip" }),
    },
  };

  const html = renderToStaticMarkup(
    createElement(
      AppContextProvider,
      {
        value: {
          bridge: bridge as Bridge,
          bridgeUrl: "http://127.0.0.1:8790",
          shell: "desktop",
          demo: false,
          health: "online",
          cause: null,
          probe: () => undefined,
          version: "0.2.0",
          routerVersion: null,
          projects: [],
          config: null,
          retry: () => undefined,
          refreshProjects: async () => undefined,
          refreshConfig: async () => undefined,
          theme: "dark",
          themePref: "dark",
          canChooseTheme: true,
          setThemePref: () => undefined,
          backdrop: "off",
          backdropPref: "off",
          setBackdropPref: () => undefined,
        },
      },
      createElement(ModesSection),
    ),
  );

  assert.match(html, /Built-in modes/);
  assert.match(html, /Ask before edits/);
  assert.match(html, /Accept edits/);
  assert.match(html, /Bypass permissions/);
  // U9 (polish 2026-12): neutral tags instead of id chips; the ids are tooltips.
  assert.match(html, /Asks first/);
  assert.match(html, />Default</);
  assert.match(html, /title="accept_edits"/);
  assert.doesNotMatch(html, /confirmation required/);
  assert.match(html, /Local modes/);
  assert.match(html, /New mode/);
  assert.match(html, /Plugin modes/);
});
