/**
 * The chat / Markdown-preview code highlighter (contract v6 decision 16). Loaded with `import()` the first
 * time a fenced block renders, so it adds nothing to the initial bundle. A compact rule tokenizer per
 * language whose token classes take the editor's own palette (`codePalette.ts`); colours only — no weight
 * or style changes — so a block keeps its exact size when it upgrades from plain text. Unknown languages
 * return null and stay plain.
 */
import { CODE_DARK, CODE_PALETTES, type CodePalette } from "./codePalette";
import { LruCache } from "./lru";

/** Token kinds, named after the Monaco theme rules they mirror. */
export type TokenKind = "comment" | "keyword" | "string" | "number" | "type" | "muted" | "strong" | "added" | "removed" | "plain";
export type Token = { text: string; kind: TokenKind };

type Rule = [RegExp, TokenKind | ((match: string) => TokenKind)];
type CompiledRule = { re: RegExp; kind: TokenKind | ((match: string) => TokenKind); fn: boolean };
type CompiledLang = {
  ascii: CompiledRule[][];
  nonAscii: CompiledRule[];
  hasComments: boolean;
  hasHash: boolean;
  hasDashComment: boolean;
};

const words = (list: string) => new Set(list.split(" "));

const JS_KEYWORDS = words(
  "abstract as async await break case catch class const continue debugger declare default delete do else enum export extends false finally for from function get if implements import in infer instanceof interface is keyof let namespace new null of package private protected public readonly return satisfies set static super switch this throw true try type typeof undefined var void while with yield",
);
const GO_KEYWORDS = words(
  "break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var nil true false iota",
);
const GO_TYPES = words(
  "bool byte complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr any",
);
const PY_KEYWORDS = words(
  "and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return True try while with yield match case self",
);
const RS_KEYWORDS = words(
  "as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while",
);
const RS_TYPES = words("bool char f32 f64 i8 i16 i32 i64 i128 isize str u8 u16 u32 u64 u128 usize String Vec Option Result Box");
const SH_KEYWORDS = words("if then else elif fi for while until do done case esac in function return export local readonly set unset source alias");
const SQL_KEYWORDS = words(
  "select from where and or not insert into values update set delete create table index view drop alter add column primary key foreign references join left right inner outer on as group by order having limit offset distinct union all null is in exists like between case when then else end returning with count sum avg min max",
);

function isPascalIdent(m: string): boolean {
  const n = m.length;
  if (n < 2) return false;
  const c0 = m.charCodeAt(0);
  if (c0 < 65 || c0 > 90) return false;
  let hasLower = false;
  for (let i = 1; i < n; i++) {
    const c = m.charCodeAt(i);
    if (c >= 97 && c <= 122) hasLower = true;
    else if (!((c >= 65 && c <= 90) || (c >= 48 && c <= 57))) return false;
  }
  return hasLower;
}

const ident =
  (keywords: Set<string>, types?: Set<string>, pascalIsType = true) =>
  (m: string): TokenKind =>
    keywords.has(m) ? "keyword" : types?.has(m) ? "type" : pascalIsType && isPascalIdent(m) ? "type" : "plain";

const NUMBER: Rule = [/\b(?:0[xX][\da-fA-F_]+|0[bB][01_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?n?)\b/y, "number"];
const PUNCT: Rule = [/[{}()[\];,.:]/y, "muted"];
const OPERATOR: Rule = [/[=+\-*/%!<>&|^~?]+/y, "muted"];
const SPACE: Rule = [/\s+/y, "plain"];

const C_COMMENTS: Rule[] = [
  [/\/\/[^\n]*/y, "comment"],
  [/\/\*[\s\S]*?(?:\*\/|$)/y, "comment"],
];

const LANGS: Record<string, Rule[]> = {
  ts: [
    SPACE,
    ...C_COMMENTS,
    [/`(?:\\[\s\S]|[^`\\])*`?/y, "string"],
    [/"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?/y, "string"],
    NUMBER,
    [/[A-Za-z_$][\w$]*/y, ident(JS_KEYWORDS)],
    PUNCT,
    OPERATOR,
  ],
  go: [
    SPACE,
    ...C_COMMENTS,
    [/`[^`]*`?/y, "string"],
    [/"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?/y, "string"],
    NUMBER,
    [/[A-Za-z_]\w*/y, ident(GO_KEYWORDS, GO_TYPES, false)],
    PUNCT,
    OPERATOR,
  ],
  json: [
    SPACE,
    ...C_COMMENTS,
    // A key (string followed by a colon) takes the keyword colour, like Monaco's `string.key.json`.
    [/"(?:\\.|[^"\\\n])*"(?=\s*:)/y, "keyword"],
    [/"(?:\\.|[^"\\\n])*"?/y, "string"],
    [/-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y, "number"],
    [/\b(?:true|false|null)\b/y, "number"],
    PUNCT,
  ],
  bash: [
    [/[ \t]+|\n/y, "plain"],
    [/#[^\n]*/y, "comment"],
    [/"(?:\\.|[^"\\])*"?|'[^']*'?/y, "string"],
    [/\$\{[^}\n]*\}?|\$[A-Za-z_]\w*|\$[0-9@#?*$!-]/y, "type"],
    [/(?<=^|\s)--?[A-Za-z][\w-]*/y, "muted"],
    [/\b\d+\b/y, "number"],
    [/[A-Za-z_][\w.-]*/y, ident(SH_KEYWORDS, undefined, false)],
    [/[|&;<>()=]+/y, "muted"],
  ],
  python: [
    SPACE,
    [/#[^\n]*/y, "comment"],
    [/(?:[rbfRBF]{0,2})(?:"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?)/y, "string"],
    [/@[A-Za-z_][\w.]*/y, "muted"],
    NUMBER,
    [/[A-Za-z_]\w*/y, ident(PY_KEYWORDS)],
    PUNCT,
    OPERATOR,
  ],
  rust: [
    SPACE,
    ...C_COMMENTS,
    [/b?"(?:\\.|[^"\\])*"?/y, "string"],
    [/'[A-Za-z_]\w*(?!')/y, "type"],
    [/'(?:\\.|[^'\\])'/y, "string"],
    NUMBER,
    [/[A-Za-z_]\w*!/y, "keyword"],
    [/[A-Za-z_]\w*/y, ident(RS_KEYWORDS, RS_TYPES)],
    PUNCT,
    OPERATOR,
  ],
  css: [
    SPACE,
    [/\/\*[\s\S]*?(?:\*\/|$)/y, "comment"],
    [/"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?/y, "string"],
    [/@[\w-]+/y, "keyword"],
    [/--?[A-Za-z][\w-]*(?=\s*:)|[A-Za-z][\w-]*(?=\s*:(?!:))/y, "number"],
    [/#[\da-fA-F]{3,8}\b/y, "number"],
    [/-?\d*\.?\d+(?:px|rem|em|%|vh|vw|ms|s|deg|fr)?/y, "number"],
    [/[.#]?[A-Za-z_][\w-]*/y, "plain"],
    [/[{}();,:>+~*[\]=]/y, "muted"],
  ],
  yaml: [
    [/[ \t]+|\n/y, "plain"],
    [/#[^\n]*/y, "comment"],
    [/[A-Za-z_][\w.-]*(?=\s*:(?:\s|$))/y, "keyword"],
    [/"(?:\\.|[^"\\\n])*"?|'[^'\n]*'?/y, "string"],
    [/\b(?:true|false|null|yes|no|on|off)\b/y, "number"],
    [/-?\d+(?:\.\d+)?\b/y, "number"],
    [/[:\-[\]{},|>&*!]/y, "muted"],
    [/[^\s#:]+/y, "string"],
  ],
  toml: [
    [/[ \t]+|\n/y, "plain"],
    [/#[^\n]*/y, "comment"],
    [/\[\[?[^\]\n]*\]?\]?/y, "keyword"],
    [/[A-Za-z_][\w.-]*(?=\s*=)/y, "keyword"],
    [/"""[\s\S]*?(?:"""|$)|"(?:\\.|[^"\\\n])*"?|'[^'\n]*'?/y, "string"],
    [/\b(?:true|false)\b/y, "number"],
    [/-?\d[\d_:.TZ-]*/y, "number"],
    [/[=,{}[\]]/y, "muted"],
    [/\S+/y, "plain"],
  ],
  sql: [
    SPACE,
    [/--[^\n]*/y, "comment"],
    [/\/\*[\s\S]*?(?:\*\/|$)/y, "comment"],
    [/'(?:''|[^'])*'?/y, "string"],
    [/\$\d+/y, "type"],
    NUMBER,
    [/[A-Za-z_]\w*/y, (m) => (SQL_KEYWORDS.has(m.toLowerCase()) ? "keyword" : "plain")],
    PUNCT,
    OPERATOR,
  ],
  html: [
    SPACE,
    [/<!--[\s\S]*?(?:-->|$)/y, "comment"],
    [/<\/?[A-Za-z][\w:-]*/y, "keyword"],
    [/\/?>/y, "keyword"],
    [/[A-Za-z_:][\w:.-]*(?==)/y, "number"],
    [/"[^"]*"?|'[^']*'?/y, "string"],
    [/[^<\s"'=]+/y, "plain"],
    [/=/y, "muted"],
  ],
};

function addChars(table: CompiledRule[][], chars: string, rule: CompiledRule) {
  for (let i = 0; i < chars.length; i++) table[chars.charCodeAt(i)]?.push(rule);
}

function addRange(table: CompiledRule[][], from: number, to: number, rule: CompiledRule) {
  for (let c = from; c <= to; c++) table[c]?.push(rule);
}

const WS_ASCII = " \t\n\r\v\f";
const PUNCT_ASCII = "{}()[];,.:";
const OP_ASCII = "=+-*/%!<>&|^~?";

function compileLang(key: string, rules: Rule[]): CompiledLang {
  const ascii: CompiledRule[][] = Array.from({ length: 128 }, () => []);
  const nonAscii: CompiledRule[] = [];
  for (const [re, kind] of rules) {
    const cr: CompiledRule = { re, kind, fn: typeof kind === "function" };
    const src = re.source;
    if (re === SPACE[0]) {
      addChars(ascii, WS_ASCII, cr);
      nonAscii.push(cr);
    } else if (src === "[ \\t]+|\\n") {
      addChars(ascii, " \t\n", cr);
    } else if (re === NUMBER[0]) {
      addRange(ascii, 48, 57, cr);
    } else if (re === PUNCT[0]) {
      addChars(ascii, PUNCT_ASCII, cr);
    } else if (re === OPERATOR[0]) {
      addChars(ascii, OP_ASCII, cr);
    } else if (src === "\\/\\/[^\\n]*" || src === "\\/\\*[\\s\\S]*?(?:\\*\\/|$)") {
      addChars(ascii, "/", cr);
    } else if (src === "#[^\\n]*") {
      addChars(ascii, "#", cr);
    } else if (src === "--[^\\n]*") {
      addChars(ascii, "-", cr);
    } else if (src.startsWith("`")) {
      addChars(ascii, "`", cr);
    } else if (src.startsWith('"') || src.startsWith("'")) {
      addChars(ascii, "\"'", cr);
    } else if (src.startsWith("[A-Za-z_$]")) {
      addRange(ascii, 65, 90, cr);
      addRange(ascii, 97, 122, cr);
      addChars(ascii, "_$", cr);
    } else if (src.startsWith("[A-Za-z_]")) {
      addRange(ascii, 65, 90, cr);
      addRange(ascii, 97, 122, cr);
      addChars(ascii, "_", cr);
    } else if (key === "json") {
      if (src.startsWith("-?\\d")) addChars(ascii, "-0123456789", cr);
      else if (src.includes("true|false")) addChars(ascii, "tfn", cr);
      else addChars(ascii, '"', cr);
    } else if (key === "bash") {
      if (src.startsWith("\\$")) addChars(ascii, "$", cr);
      else if (src.startsWith("(?<=^|\\s)--?")) addChars(ascii, "-", cr);
      else if (src === "\\b\\d+\\b") addRange(ascii, 48, 57, cr);
      else addChars(ascii, "|&;<>()=", cr);
    } else if (key === "python") {
      if (src.startsWith("(?:[rbfRBF]")) addChars(ascii, "rbfRBF\"'", cr);
      else addChars(ascii, "@", cr);
    } else if (key === "rust") {
      if (src.startsWith("b?")) addChars(ascii, 'b"', cr);
      else addChars(ascii, "'", cr);
    } else if (key === "css") {
      if (src.startsWith("@")) addChars(ascii, "@", cr);
      else if (src.startsWith("--?[A-Za-z]")) {
        addChars(ascii, "-", cr);
        addRange(ascii, 65, 90, cr);
        addRange(ascii, 97, 122, cr);
      } else if (src.startsWith("#")) addChars(ascii, "#", cr);
      else if (src.startsWith("-?\\d")) addChars(ascii, "-.0123456789", cr);
      else if (src.startsWith("[.#]?")) {
        addChars(ascii, ".#_", cr);
        addRange(ascii, 65, 90, cr);
        addRange(ascii, 97, 122, cr);
      } else addChars(ascii, "{}();,:>+~*[]=", cr);
    } else if (key === "yaml") {
      if (src.includes("true|false")) addChars(ascii, "tfnyo", cr);
      else if (src.startsWith("-?\\d")) addChars(ascii, "-0123456789", cr);
      else if (src.startsWith("[:\\-")) addChars(ascii, ":-[],{}|>&*!", cr);
      else {
        for (let c = 0; c < 128; c++) {
          if (!WS_ASCII.includes(String.fromCharCode(c)) && c !== 35 && c !== 58) ascii[c]?.push(cr);
        }
        nonAscii.push(cr);
      }
    } else if (key === "toml") {
      if (src.startsWith("\\[\\[?")) addChars(ascii, "[", cr);
      else if (src.includes('"""')) addChars(ascii, "\"'", cr);
      else if (src.includes("true|false")) addChars(ascii, "tf", cr);
      else if (src.startsWith("-?\\d")) addChars(ascii, "-0123456789", cr);
      else if (src === "[=,{}[\\]]") addChars(ascii, "=,{}[]", cr);
      else {
        for (let c = 0; c < 128; c++) {
          if (!WS_ASCII.includes(String.fromCharCode(c))) ascii[c]?.push(cr);
        }
        nonAscii.push(cr);
      }
    } else if (key === "sql") {
      if (src.startsWith("'")) addChars(ascii, "'", cr);
      else addChars(ascii, "$", cr);
    } else if (key === "html") {
      if (src.startsWith("<!--") || src.startsWith("<\\/?")) addChars(ascii, "<", cr);
      else if (src.startsWith("\\/?>")) addChars(ascii, "/>", cr);
      else if (src.startsWith("[A-Za-z_:]")) {
        addRange(ascii, 65, 90, cr);
        addRange(ascii, 97, 122, cr);
        addChars(ascii, "_:", cr);
      } else if (src.startsWith("[^<")) {
        for (let c = 0; c < 128; c++) {
          if (!WS_ASCII.includes(String.fromCharCode(c)) && c !== 60 && c !== 34 && c !== 39 && c !== 61) ascii[c]?.push(cr);
        }
        nonAscii.push(cr);
      } else addChars(ascii, "=", cr);
    }
  }
  return {
    ascii,
    nonAscii,
    hasComments: key === "ts" || key === "go" || key === "json" || key === "css" || key === "sql" || key === "rust",
    hasHash: key === "bash" || key === "python" || key === "yaml" || key === "toml",
    hasDashComment: key === "sql",
  };
}

const COMPILED: Record<string, CompiledLang> = {};
function compiledOf(key: string): CompiledLang | null {
  const cached = COMPILED[key];
  if (cached) return cached;
  const rules = LANGS[key];
  if (!rules) return null;
  const compiled = compileLang(key, rules);
  COMPILED[key] = compiled;
  return compiled;
}

const ALIASES: Record<string, string> = {
  typescript: "ts",
  tsx: "ts",
  js: "ts",
  jsx: "ts",
  javascript: "ts",
  mjs: "ts",
  cjs: "ts",
  golang: "go",
  jsonc: "json",
  json5: "json",
  sh: "bash",
  shell: "bash",
  zsh: "bash",
  console: "bash",
  shellscript: "bash",
  py: "python",
  rs: "rust",
  scss: "css",
  less: "css",
  yml: "yaml",
  xml: "html",
  svg: "html",
  vue: "html",
  postgres: "sql",
  postgresql: "sql",
  psql: "sql",
  patch: "diff",
};

/** The language a fence names, if we colour it. */
export function languageOf(lang: string | undefined): string | null {
  if (!lang) return null;
  const l = lang.toLowerCase();
  const key = ALIASES[l] ?? l;
  return key === "diff" || key in LANGS ? key : null;
}

/** Diffs are line-based: additions, removals, hunk headers and file headers. */
function diff(code: string): Token[] {
  if (code.length === 0) return [{ text: "", kind: "plain" }];
  const out: Token[] = [];
  let pos = 0;
  let runStart = 0;
  let runKind: TokenKind | null = null;
  while (pos < code.length) {
    const nl = code.indexOf("\n", pos);
    const end = nl < 0 ? code.length : nl + 1;
    const c0 = code.charCodeAt(pos);
    let kind: TokenKind = "plain";
    if (c0 === 43) kind = code.startsWith("+++", pos) ? "strong" : "added";
    else if (c0 === 45) kind = code.startsWith("---", pos) ? "strong" : "removed";
    else if (c0 === 64) {
      if (code.startsWith("@@", pos)) kind = "keyword";
    } else if (c0 === 100) {
      if (code.startsWith("diff ", pos)) kind = "strong";
    } else if (c0 === 105) {
      if (code.startsWith("index ", pos)) kind = "strong";
    }
    if (runKind === null) {
      runKind = kind;
      runStart = pos;
    } else if (kind !== runKind) {
      out.push({ text: code.slice(runStart, pos), kind: runKind });
      runKind = kind;
      runStart = pos;
    }
    pos = end;
  }
  if (runKind !== null && runStart < code.length) out.push({ text: code.slice(runStart), kind: runKind });
  return out;
}

function isIdentChar(c: number, allowDollar: boolean): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || (allowDollar && c === 36);
}

function isOpChar(c: number): boolean {
  return (
    c === 61 ||
    c === 43 ||
    c === 45 ||
    c === 42 ||
    c === 47 ||
    c === 37 ||
    c === 33 ||
    c === 60 ||
    c === 62 ||
    c === 38 ||
    c === 124 ||
    c === 94 ||
    c === 126 ||
    c === 63
  );
}

function isPunctChar(c: number): boolean {
  return c === 123 || c === 125 || c === 40 || c === 41 || c === 91 || c === 93 || c === 59 || c === 44 || c === 46 || c === 58;
}

function scanQuotedString(code: string, i: number, n: number, quote: number): { next: number; closed: boolean } {
  let p = i + 1;
  while (p < n) {
    const ch = code.charCodeAt(p);
    if (ch === quote) return { next: p + 1, closed: true };
    if (ch === 10) return { next: p, closed: false };
    if (ch === 92) {
      if (p + 1 >= n) return { next: p, closed: false };
      const esc = code.charCodeAt(p + 1);
      if (esc === 10 || esc === 13 || esc === 0x2028 || esc === 0x2029) return { next: p, closed: false };
      p += 2;
      continue;
    }
    p++;
  }
  return { next: p, closed: false };
}

function isJsonColonAhead(code: string, from: number, n: number): boolean {
  let p = from;
  while (p < n) {
    const ch = code.charCodeAt(p);
    if (ch === 58) return true;
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 11 || ch === 12) {
      p++;
      continue;
    }
    if (ch >= 128 && /\s/.test(code[p] ?? "")) {
      p++;
      continue;
    }
    return false;
  }
  return false;
}

const TOKEN_CACHE_MAX = 256;
const TOKEN_CACHE_MAX_CHARS = 50_000;
const tokenCache = new LruCache<string, Token[]>(TOKEN_CACHE_MAX);

/** Tokens for `code` in `lang`, or null for a language we leave plain. The tokens' text is exactly `code`. */
export function tokenize(code: string, lang: string | undefined): Token[] | null {
  const key = languageOf(lang);
  if (!key) return null;
  const cacheable = code.length <= TOKEN_CACHE_MAX_CHARS;
  const cacheKey = cacheable ? `${key}:${code}` : "";
  if (cacheable) {
    const hit = tokenCache.get(cacheKey);
    if (hit) return hit;
  }
  if (key === "diff") {
    const tokens = diff(code);
    if (cacheable) tokenCache.set(cacheKey, tokens);
    return tokens;
  }
  const compiled = compiledOf(key);
  if (!compiled) return null;
  const out: Token[] = [];
  const n = code.length;
  let i = 0;
  let runStart = 0;
  let runKind: TokenKind | null = null;
  const allowDollar = key === "ts";
  const hasIdentFast = key === "ts" || key === "go" || key === "sql";
  const hasPunctFast = hasIdentFast || key === "json" || key === "python" || key === "rust";
  const hasOpFast = hasIdentFast || key === "python" || key === "rust";
  const hasQuoteFast = key === "ts" || key === "go" || key === "json";

  while (i < n) {
    const c = code.charCodeAt(i);
    let next = i + 1;
    let kind: TokenKind = "plain";
    let matched = false;

    if (c === 32 || c === 9 || c === 10 || c === 13) {
      if (key === "bash" || key === "yaml" || key === "toml") {
        if (c === 32 || c === 9) {
          while (next < n) {
            const nc = code.charCodeAt(next);
            if (nc !== 32 && nc !== 9) break;
            next++;
          }
          matched = true;
        } else if (c === 10) {
          matched = true;
        }
      } else {
        while (next < n) {
          const nc = code.charCodeAt(next);
          if (nc !== 32 && nc !== 9 && nc !== 10 && nc !== 13) break;
          next++;
        }
        matched = true;
      }
    } else if (c === 47 && compiled.hasComments) {
      const c1 = code.charCodeAt(i + 1);
      if (c1 === 47 && key !== "css" && key !== "sql") {
        const nl = code.indexOf("\n", i + 2);
        next = nl < 0 ? n : nl;
        kind = "comment";
        matched = true;
      } else if (c1 === 42) {
        const close = code.indexOf("*/", i + 2);
        next = close < 0 ? n : close + 2;
        kind = "comment";
        matched = true;
      }
    } else if (c === 35 && compiled.hasHash) {
      const nl = code.indexOf("\n", i + 1);
      next = nl < 0 ? n : nl;
      kind = "comment";
      matched = true;
    } else if (c === 45 && compiled.hasDashComment && code.charCodeAt(i + 1) === 45) {
      const nl = code.indexOf("\n", i + 2);
      next = nl < 0 ? n : nl;
      kind = "comment";
      matched = true;
    } else if (hasQuoteFast && (c === 34 || (c === 39 && key !== "json"))) {
      const res = scanQuotedString(code, i, n, c);
      next = res.next;
      kind = key === "json" && res.closed && isJsonColonAhead(code, next, n) ? "keyword" : "string";
      matched = true;
    } else if (hasIdentFast && ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || (allowDollar && c === 36))) {
      while (next < n && isIdentChar(code.charCodeAt(next), allowDollar)) next++;
      const word = code.slice(i, next);
      if (key === "ts") kind = JS_KEYWORDS.has(word) ? "keyword" : isPascalIdent(word) ? "type" : "plain";
      else if (key === "go") kind = GO_KEYWORDS.has(word) ? "keyword" : GO_TYPES.has(word) ? "type" : "plain";
      else kind = SQL_KEYWORDS.has(word.toLowerCase()) ? "keyword" : "plain";
      matched = true;
    } else if (hasPunctFast && isPunctChar(c)) {
      kind = "muted";
      matched = true;
    } else if (hasOpFast && isOpChar(c)) {
      while (next < n) {
        const nc = code.charCodeAt(next);
        if (!isOpChar(nc)) break;
        if (nc === 47 && compiled.hasComments) {
          const nc1 = code.charCodeAt(next + 1);
          if ((nc1 === 47 && key !== "sql") || nc1 === 42) break;
        } else if (nc === 45 && compiled.hasDashComment && code.charCodeAt(next + 1) === 45) {
          break;
        }
        next++;
      }
      kind = "muted";
      matched = true;
    }

    if (!matched) {
      const bucket = c < 128 ? compiled.ascii[c] : compiled.nonAscii;
      if (bucket) {
        for (const rule of bucket) {
          rule.re.lastIndex = i;
          const m = rule.re.exec(code);
          if (m && m[0].length > 0) {
            next = i + m[0].length;
            kind = rule.fn ? (rule.kind as (match: string) => TokenKind)(m[0]) : (rule.kind as TokenKind);
            break;
          }
        }
      }
    }

    if (runKind === null) {
      runKind = kind;
      runStart = i;
    } else if (kind !== runKind) {
      out.push({ text: code.slice(runStart, i), kind: runKind });
      runKind = kind;
      runStart = i;
    }
    i = next;
  }

  if (runKind !== null && runStart < n) out.push({ text: code.slice(runStart), kind: runKind });
  if (cacheable) tokenCache.set(cacheKey, out);
  return out;
}

const COLOR: Record<Exclude<TokenKind, "plain">, (p: CodePalette) => string> = {
  comment: (p) => p.comment,
  keyword: (p) => p.keyword,
  string: (p) => p.string,
  number: (p) => p.number,
  type: (p) => p.type,
  muted: (p) => p.muted,
  strong: (p) => p.strong,
  added: (p) => p.string,
  removed: (p) => p.err,
};

/** The token classes' colours for all themes, written once into the document (the palette is the source). */
export function installTokenStyles(doc: Document = document): void {
  if (doc.getElementById("octo-code-tokens")) return;
  const rules = (scope: string, p: CodePalette) =>
    Object.entries(COLOR)
      .map(([kind, color]) => `${scope} .octo-tok-${kind}{color:${color(p)}}`)
      .join("\n");
  const themed = (Object.entries(CODE_PALETTES) as [keyof typeof CODE_PALETTES, CodePalette][])
    .filter(([name]) => name !== "dark")
    .map(([name, palette]) => rules(`:root[data-theme="${name}"]`, palette));
  const style = doc.createElement("style");
  style.id = "octo-code-tokens";
  style.textContent = [rules(":root", CODE_DARK), ...themed, `:root .octo-tok-plain{color:inherit}`].join("\n");
  doc.head.appendChild(style);
}
