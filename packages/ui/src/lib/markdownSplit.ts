const CONTINUATION_LINE = /^\s*(?:[-*+]|\d+[.)]|>|\||={2,}|-{2,}| {4}|\t)/;

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;

function isBlankLine(line: string): boolean {
  if (line.length === 0) return true;
  const first = line.charCodeAt(0);
  if (first > 32 && first < 127) return false;
  return line.trim() === "";
}

function matchFence(line: string): RegExpExecArray | null {
  let s = 0;
  const max = line.length < 3 ? line.length : 3;
  while (s < max && line.charCodeAt(s) === 32) s++;
  if (s >= line.length) return null;
  const c = line.charCodeAt(s);
  if (c !== 96 && c !== 126) return null;
  return FENCE_RE.exec(line);
}

type SplitCheckpoint = {
  lastText: string;
  lastStable: readonly string[];
  lastTail: string;
  prefix: string;
  pos: number;
  firstChar: number;
  midChar: number;
  lastChar: number;
  stable: readonly string[];
  blockStart: number;
  fence: string | null;
  lastNonEmpty: string;
  inBlankRun: boolean;
  splitCandidate: number;
};

const SPLIT_CACHE_MAX = 8;
const splitCache: SplitCheckpoint[] = [];

function promoteCheckpoint(index: number): SplitCheckpoint {
  const entry = splitCache[index];
  if (!entry) throw new Error("invalid split cache index");
  if (index > 0) {
    splitCache.splice(index, 1);
    splitCache.unshift(entry);
  }
  return entry;
}

/**
 * Splits completed leading Markdown blocks away from the active trailing block while streaming so ReactMarkdown only
 * re-parses the actively growing paragraph/code block on each animation frame. Preserves 1:1 text concatenation.
 */
export function splitStableMarkdown(text: string): { stable: string[]; tail: string } {
  if (!text.includes("\n\n")) return { stable: [], tail: text };

  let matched: SplitCheckpoint | null = null;
  let bestPrefixLen = -1;
  const textLen = text.length;
  const textFirst = text.charCodeAt(0);
  for (let i = 0; i < splitCache.length; i++) {
    const entry = splitCache[i];
    if (!entry) continue;
    if (entry.lastText === text) {
      promoteCheckpoint(i);
      return { stable: entry.lastStable.slice(), tail: entry.lastTail };
    }
    const pLen = entry.pos;
    if (
      pLen > bestPrefixLen &&
      textLen >= pLen &&
      entry.firstChar === textFirst &&
      entry.midChar === text.charCodeAt(pLen >>> 1) &&
      entry.lastChar === text.charCodeAt(pLen - 1) &&
      text.startsWith(entry.prefix)
    ) {
      matched = entry;
      bestPrefixLen = pLen;
    }
  }

  let stable: string[];
  let blockStart: number;
  let pos: number;
  let fence: string | null;
  let lastNonEmpty: string;
  let inBlankRun: boolean;
  let splitCandidate: number;

  if (matched) {
    stable = matched.stable.slice();
    blockStart = matched.blockStart;
    pos = matched.pos;
    fence = matched.fence;
    lastNonEmpty = matched.lastNonEmpty;
    inBlankRun = matched.inBlankRun;
    splitCandidate = matched.splitCandidate;
  } else {
    stable = [];
    blockStart = 0;
    pos = 0;
    fence = null;
    lastNonEmpty = "";
    inBlankRun = false;
    splitCandidate = -1;
  }

  let cpPos = matched ? matched.pos : -1;
  let cpStable: readonly string[] | null = matched ? matched.stable : null;
  let cpBlockStart = blockStart;
  let cpFence = fence;
  let cpLastNonEmpty = lastNonEmpty;
  let cpInBlankRun = inBlankRun;
  let cpSplitCandidate = splitCandidate;

  while (pos < textLen) {
    const nl = text.indexOf("\n", pos);
    if (nl < 0 && pos > cpPos) {
      cpPos = pos;
      cpStable = cpStable?.length === stable.length ? cpStable : stable.slice();
      cpBlockStart = blockStart;
      cpFence = fence;
      cpLastNonEmpty = lastNonEmpty;
      cpInBlankRun = inBlankRun;
      cpSplitCandidate = splitCandidate;
    }
    const end = nl < 0 ? textLen : nl + 1;
    let lineEnd = nl < 0 ? textLen : nl;
    if (lineEnd > pos && text.charCodeAt(lineEnd - 1) === 13) lineEnd--;
    const line = text.slice(pos, lineEnd);

    const wasInFence = fence !== null;
    const fenceMatch = matchFence(line);
    const marker = fenceMatch?.[1];
    if (fenceMatch && marker) {
      if (fence === null) fence = marker;
      else if (marker.startsWith(fence.charAt(0)) && marker.length >= fence.length && isBlankLine(line.slice(fenceMatch[0].length))) fence = null;
    }

    const blank = isBlankLine(line);
    if (!wasInFence && fence === null && blank) {
      if (!inBlankRun && lastNonEmpty !== "" && !CONTINUATION_LINE.test(lastNonEmpty)) {
        splitCandidate = end;
      } else if (splitCandidate >= 0) {
        splitCandidate = end;
      }
      inBlankRun = true;
    } else {
      if (inBlankRun && splitCandidate > blockStart && !wasInFence && !CONTINUATION_LINE.test(line)) {
        stable.push(text.slice(blockStart, splitCandidate));
        blockStart = splitCandidate;
      }
      inBlankRun = false;
      splitCandidate = -1;
      if (!blank) lastNonEmpty = line;
    }
    pos = end;
  }

  if (pos > cpPos && text.charCodeAt(textLen - 1) === 10) {
    cpPos = pos;
    cpStable = cpStable?.length === stable.length ? cpStable : stable.slice();
    cpBlockStart = blockStart;
    cpFence = fence;
    cpLastNonEmpty = lastNonEmpty;
    cpInBlankRun = inBlankRun;
    cpSplitCandidate = splitCandidate;
  }

  const tail = text.slice(blockStart);
  if (cpPos >= 0 && cpStable !== null) {
    if (matched?.pos === cpPos) {
      matched.lastText = text;
      matched.lastStable = stable.length === cpStable.length ? cpStable : stable.slice();
      matched.lastTail = tail;
      const idx = splitCache.indexOf(matched);
      if (idx > 0) promoteCheckpoint(idx);
    } else {
      const prefix = cpPos === textLen ? text : text.slice(0, cpPos);
      const nextEntry: SplitCheckpoint = {
        lastText: text,
        lastStable: stable.length === cpStable.length ? cpStable : stable.slice(),
        lastTail: tail,
        prefix,
        pos: cpPos,
        firstChar: prefix.charCodeAt(0),
        midChar: prefix.charCodeAt(cpPos >>> 1),
        lastChar: prefix.charCodeAt(cpPos - 1),
        stable: cpStable,
        blockStart: cpBlockStart,
        fence: cpFence,
        lastNonEmpty: cpLastNonEmpty,
        inBlankRun: cpInBlankRun,
        splitCandidate: cpSplitCandidate,
      };
      if (matched) {
        const idx = splitCache.indexOf(matched);
        if (idx >= 0) splitCache.splice(idx, 1);
      }
      splitCache.unshift(nextEntry);
      if (splitCache.length > SPLIT_CACHE_MAX) splitCache.pop();
    }
  }

  return { stable, tail };
}

/**
 * If `text` starts with an unclosed fenced code block (``` or ~~~) whose opening line has completed,
 * returns its `lang` and body `code` so streaming renders a plain `<pre><code>` without re-running ReactMarkdown.
 */
export function parseStreamingFence(text: string): { lang: string | undefined; code: string } | null {
  const open = matchFence(text);
  const marker = open?.[1];
  if (!open || !marker) return null;
  const nl = text.indexOf("\n", open[0].length);
  if (nl < 0) return null;
  const infoEnd = nl > open[0].length && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
  const info = text.slice(open[0].length, infoEnd).trim();
  const fenceChar = marker.charAt(0);
  if (fenceChar === "`" && info.includes("`")) return null;
  const lang = info ? info.split(/\s+/, 1)[0] : undefined;
  let pos = nl + 1;
  while (pos < text.length) {
    const lineNl = text.indexOf("\n", pos);
    const end = lineNl < 0 ? text.length : lineNl + 1;
    let lineEnd = lineNl < 0 ? text.length : lineNl;
    if (lineEnd > pos && text.charCodeAt(lineEnd - 1) === 13) lineEnd--;
    const line = text.slice(pos, lineEnd);
    const close = matchFence(line);
    const closeMarker = close?.[1];
    if (close && closeMarker && closeMarker.startsWith(fenceChar) && closeMarker.length >= marker.length && isBlankLine(line.slice(close[0].length))) {
      return null;
    }
    pos = end;
  }
  let code = text.slice(nl + 1);
  if (code.endsWith("\r\n")) code = code.slice(0, -2);
  else if (code.endsWith("\n")) code = code.slice(0, -1);
  return { lang, code };
}

const REF_DEF = /^ {0,3}\[[^\]]+\]:\s+\S/m;
const HEADING_START = /^ {0,3}#{1,6}\s/;

/**
 * Groups a long static Markdown document into ~`minChars`-sized sections so each section can use
 * `content-visibility: auto` during scrolling. Returns null for short documents or documents with
 * reference-style link definitions (which can span sections).
 */
export function splitMarkdownSections(text: string, minChars = 2400): string[] | null {
  if (text.length < minChars * 1.5 || REF_DEF.test(text)) return null;
  const { stable, tail } = splitStableMarkdown(text);
  const blocks = tail ? [...stable, tail] : stable;
  if (blocks.length < 2) return null;
  const sections: string[] = [];
  let buf = "";
  for (const block of blocks) {
    if (buf.length > 0 && (buf.length >= minChars || (buf.length >= minChars / 2 && HEADING_START.test(block)))) {
      sections.push(buf);
      buf = block;
    } else {
      buf += block;
    }
  }
  if (buf) sections.push(buf);
  return sections.length > 1 ? sections : null;
}
