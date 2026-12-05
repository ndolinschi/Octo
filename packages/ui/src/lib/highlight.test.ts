import assert from "node:assert/strict";
import test from "node:test";
import { languageOf, tokenize } from "./highlight";

const join = (code: string, lang: string) => (tokenize(code, lang) ?? []).map((t) => t.text).join("");
const kinds = (code: string, lang: string) => (tokenize(code, lang) ?? []).filter((t) => t.kind !== "plain").map((t) => `${t.kind}:${t.text.trim()}`);

test("tokens reproduce the code exactly (the block keeps its size)", () => {
  const samples: [string, string][] = [
    ["ts", "const a = `x ${y}`; // hi\nexport function f(): Money { return 1_000n; }"],
    ["go", "func total(lines []Line) int64 {\n\tvar sum int64\n\treturn sum // ok\n}"],
    ["json", '{ "a": 1, "b": [true, null, "s"] }'],
    ["bash", 'pnpm settle --region eu | jq ".x" # done\necho $HOME'],
    ["diff", "@@ -1 +1 @@\n-old\n+new\n ctx\n"],
    ["python", 'def f(x):\n    """doc"""\n    return x  # c'],
    ["sql", "select * from t where a = 'x' -- c"],
  ];
  for (const [lang, code] of samples) assert.equal(join(code, lang), code, lang);
});

test("keywords, strings, comments, numbers and types get their kinds", () => {
  assert.deepEqual(
    kinds("const x = 'a'; // c", "ts").filter((k) => !k.startsWith("muted")),
    ["keyword:const", "string:'a'", "comment:// c"],
  );
  assert.ok(kinds("let n: Money = 42", "typescript").includes("type:Money"));
  assert.ok(kinds("let n = 42", "js").includes("number:42"));
  assert.ok(kinds("var sum int64", "go").includes("type:int64"));
  assert.ok(kinds('{"key": "value"}', "json").includes('keyword:"key"'));
  assert.ok(kinds('{"key": "value"}', "json").includes('string:"value"'));
});

test("diff lines are added / removed / hunk", () => {
  assert.deepEqual(kinds("@@ -1 +1 @@\n-a\n+b\n", "diff"), ["keyword:@@ -1 +1 @@", "removed:-a", "added:+b"]);
});

test("unknown languages stay plain", () => {
  assert.equal(tokenize("anything", "brainfuck"), null);
  assert.equal(tokenize("anything", undefined), null);
  assert.equal(languageOf("TSX"), "ts");
  assert.equal(languageOf("shell"), "bash");
});

test("all supported languages tokenize with exact 1:1 text concatenation", () => {
  const cases: [string, string][] = [
    ["ts", "/* multi\nline */ const HTTP = 0xff_1; type UserID = string; // trailing\nconst s = `a \\`b\\` ${c}`; @dec\nconst u = 'café 🚀';"],
    ["go", "package main\n// c\n/* b */\nfunc main() { s := `raw\n`; x := 0b1010; var e error; _ = e }"],
    ["json", '{\n  // jsonc\n  "name": "octo",\n  "count": -1.5e+2,\n  "ok": true,\n  "nil": null\n}'],
    ["bash", "#!/bin/bash\npnpm test --filter @octo/ui -v\nexport X=${FOO:-bar} $1 $?\nif [ -f 'a' ]; then echo \"ok\"; fi"],
    ["python", "@decorator\ndef f(x: int) -> None:\n    s = r\"raw\\n\" + f'''hi''' + b\"bytes\"\n    return True # end"],
    ["rust", 'fn main() {\n    let s: &\'static str = b"hi";\n    println!("{}", 42_u32); // ok\n}'],
    ["css", "/* c */ @media screen { .btn:hover { --gap: 1.5rem; color: #ff00aa; width: 100%; } }"],
    ["yaml", "# cfg\nname: octo-app\nenabled: true\ncount: -42.5\ntags: [a, b]\nnote: 'hello'\n"],
    ["toml", '[package]\nname = "octo"\nflag = false\ndate = 2026-12-05T10:00:00Z\n# end\n'],
    ["sql", "-- q\nSELECT a, count(*) FROM items WHERE id = $1 AND name = 'it''s' /* done */;"],
    ["html", '<!-- hi --><div class="x" data-id=1>hello &amp; bye</div><br/>'],
    ["diff", "diff --git a/x b/x\nindex 1..2 100644\n--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n keep\n-del\n+add\n"],
  ];
  for (const [lang, code] of cases) {
    const tokens = tokenize(code, lang);
    assert.ok(tokens !== null, lang);
    assert.equal(tokens.map((t) => t.text).join(""), code, `concat mismatch for ${lang}`);
    // Repeat call exercises bounded LRU cache cleanly
    assert.deepEqual(tokenize(code, lang), tokens, `cache mismatch for ${lang}`);
  }
  assert.deepEqual(tokenize("", "diff"), [{ text: "", kind: "plain" }]);
});
