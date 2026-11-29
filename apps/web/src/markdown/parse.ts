/**
 * Safe markdown for GitHub prose: issue, pull request, discussion and comment bodies. The parser returns plain
 * data only, and Markdown.tsx turns it into React elements. Raw HTML stays text, and no source text is ever set
 * as HTML (privacy rule 23). Links keep only http, https and mailto URLs.
 */

export type Align = "left" | "center" | "right" | null;

export type Inline =
  | { type: "text"; value: string }
  | { type: "code"; value: string }
  | { type: "break" }
  | { type: "strong"; children: Inline[] }
  | { type: "emphasis"; children: Inline[] }
  | { type: "strike"; children: Inline[] }
  | { type: "link"; href: string; children: Inline[] };

export interface ListItem {
  /** null for an ordinary item; true or false for a task item ([x] or [ ]). */
  checked: boolean | null;
  children: Block[];
}

export type Block =
  | { type: "paragraph"; children: Inline[] }
  | { type: "heading"; level: 3 | 4 | 5 | 6; children: Inline[] }
  | { type: "code"; language: string | null; text: string }
  | { type: "quote"; children: Block[] }
  | { type: "list"; ordered: boolean; start: number; items: ListItem[] }
  | { type: "table"; align: Align[]; head: Inline[][]; rows: Inline[][][] }
  | { type: "rule" };

const MAX_CHARS = 200000;
const MAX_QUOTE_DEPTH = 20;
const MAX_LIST_DEPTH = 6;
const MAX_EMPHASIS_DEPTH = 10;
/** Link labels nest only this deep; deeper brackets stay text. */
const MAX_LABEL_DEPTH = 8;
/** The longest link destination, title or bare URL that is scanned. */
const MAX_URL = 2048;

const OPEN_FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const CLOSE_FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const RULE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const QUOTE = /^ {0,3}>[ \t]?/;
const MARKER = /^([ \t]*)(?:([-*+])|(\d{1,9})([.)]))(?=[ \t]|$)[ \t]*(.*)$/;
const TASK = /^\[([ xX])\](?=[ \t]|$)[ \t]*/;
const ASCII_PUNCT = /^[!-\/:-@[-`{-~]$/;
const AUTOLINK = /<((?:https?|mailto):[^\s<>]+)>/iy;
const BARE_URL = /https?:\/\/[^\s<]+/iy;

/** The URL when it may be linked (http, https or mailto after trimming and lower-casing the scheme), else null. */
export function safeHref(url: string): string | null {
  const trimmed = url.trim();
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(trimmed)?.[1]?.toLowerCase();
  return scheme === "http" || scheme === "https" || scheme === "mailto" ? trimmed : null;
}

/** Parses GitHub-flavoured markdown into blocks. Input past 200000 characters ends with a notice. */
export function parseMarkdown(src: string): Block[] {
  const text = src.replace(/\r\n?/g, "\n");
  const kept = text.slice(0, MAX_CHARS);
  // The link destinations and titles read by one call are capped at four times the length of the text parsed.
  const blocks = parseBlocks(kept.split("\n"), { quotes: 0, lists: 0, budget: { left: 4 * kept.length } });
  if (text.length > MAX_CHARS) blocks.push({ type: "paragraph", children: [{ type: "text", value: "Text continues on GitHub." }] });
  return blocks;
}

// ---------------------------------------------------------------- blocks

/** The characters of link destinations and titles that one parse may still read (see readDestination). */
interface Budget {
  left: number;
}

interface Ctx {
  quotes: number;
  lists: number;
  budget: Budget;
}

interface Fence {
  ch: string;
  len: number;
  info: string;
  /** The columns of indentation on the opening line: each content line loses up to this many. */
  indent: number;
}

interface Marker {
  indent: number;
  ordered: boolean;
  /** "-", "*" or "+" for a bullet; "." or ")" for an ordered item. */
  kind: string;
  num: number;
  rest: string;
  /** The column where the item's text starts: the indent, the marker and the spaces after it. */
  content: number;
}

const isBlank = (line: string): boolean => /^[ \t]*$/.test(line);

/** Columns of leading whitespace; a tab moves to the next multiple of four. */
function indentOf(line: string): number {
  let col = 0;
  for (const ch of line) {
    if (ch === " ") col++;
    else if (ch === "\t") col += 4 - (col % 4);
    else break;
  }
  return col;
}

/** Removes up to `cols` columns of leading whitespace. A tab split by the cut becomes spaces. */
function stripIndent(line: string, cols: number): string {
  let col = 0;
  let k = 0;
  while (k < line.length && col < cols) {
    const ch = line.charAt(k);
    if (ch === " ") {
      col++;
      k++;
    } else if (ch === "\t") {
      const width = 4 - (col % 4);
      if (col + width > cols) return " ".repeat(col + width - cols) + line.slice(k + 1);
      col += width;
      k++;
    } else break;
  }
  return line.slice(k);
}

function parseBlocks(lines: string[], ctx: Ctx): Block[] {
  const blocks: Block[] = [];
  // The last line holding "-->": a block comment that opens before it has an end.
  let lastClose = lines.length - 1;
  while (lastClose >= 0 && !(lines[lastClose] ?? "").includes("-->")) lastClose--;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    const fence = openFence(line);
    const heading = matchHeading(line);
    if (isBlank(line)) i++;
    else if (indentOf(line) >= 4) i = readIndentedCode(lines, i, blocks);
    else if (i < lastClose && startsBlockComment(line)) i = skipComment(lines, i, ctx, blocks);
    else if (fence) i = readFence(lines, i, fence, blocks);
    else if (heading) {
      blocks.push({ type: "heading", level: heading.level, children: parseInlines(heading.text, ctx.budget) });
      i++;
    } else if (RULE.test(line)) {
      blocks.push({ type: "rule" });
      i++;
    } else if (ctx.quotes < MAX_QUOTE_DEPTH && QUOTE.test(line)) i = readQuote(lines, i, ctx, blocks);
    else if (ctx.lists < MAX_LIST_DEPTH && matchMarker(line)) i = readList(lines, i, ctx, blocks);
    else if (isTableStart(lines, i)) i = readTable(lines, i, ctx, blocks);
    else i = readParagraph(lines, i, ctx, blocks);
  }
  return blocks;
}

/** Whether `line` starts a block that interrupts a paragraph (or, with inParagraph false, a list item's lazy text). */
function startsBlock(line: string, ctx: Ctx, inParagraph: boolean): boolean {
  // Four or more columns of indentation never start a block here: such a line continues a paragraph or an item.
  if (indentOf(line) >= 4) return false;
  if (openFence(line) || matchHeading(line) || RULE.test(line)) return true;
  if (ctx.quotes < MAX_QUOTE_DEPTH && QUOTE.test(line)) return true;
  const marker = ctx.lists < MAX_LIST_DEPTH ? matchMarker(line) : null;
  // As in CommonMark, an empty item, or an ordered item not numbered 1, cannot interrupt a paragraph.
  return marker !== null && (!inParagraph || (marker.rest !== "" && (!marker.ordered || marker.num === 1)));
}

function openFence(line: string): Fence | null {
  const m = OPEN_FENCE.exec(line);
  if (!m) return null;
  const run = m[1] ?? "";
  const info = (m[2] ?? "").trim();
  // A backtick fence cannot have a backtick in its info string, so such a line is inline code.
  if (run.startsWith("`") && info.includes("`")) return null;
  return { ch: run.charAt(0), len: run.length, info, indent: indentOf(line) };
}

function closesFence(line: string, fence: Fence): boolean {
  const run = CLOSE_FENCE.exec(line)?.[1] ?? "";
  return run.charAt(0) === fence.ch && run.length >= fence.len;
}

/** The first word of the info string, when it is a plausible language name. */
function languageOf(info: string): string | null {
  const word = (info.split(/\s+/)[0] ?? "").toLowerCase();
  return /^[a-z0-9+#.-]{1,20}$/.test(word) ? word : null;
}

function readFence(lines: string[], start: number, fence: Fence, blocks: Block[]): number {
  const body: string[] = [];
  let i = start + 1;
  // An unclosed fence runs to the end of its container. Each content line loses up to the fence's own indentation, as in CommonMark.
  while (i < lines.length && !closesFence(lines[i] ?? "", fence)) {
    body.push(stripIndent(lines[i] ?? "", fence.indent));
    i++;
  }
  blocks.push({ type: "code", language: languageOf(fence.info), text: body.join("\n") });
  return i + 1;
}

/**
 * An indented code block: lines indented four columns or more, outside a list item and not continuing a paragraph.
 * A blank line stays inside it, a line indented less ends it, and each line loses exactly four columns, as in CommonMark.
 */
function readIndentedCode(lines: string[], start: number, blocks: Block[]): number {
  let end = start;
  for (let j = start; j < lines.length; j++) {
    const line = lines[j] ?? "";
    if (isBlank(line)) continue;
    if (indentOf(line) < 4) break;
    end = j + 1;
  }
  const code = lines.slice(start, end);
  blocks.push({ type: "code", language: null, text: code.map((line) => stripIndent(line, 4)).join("\n") });
  return end;
}

/** Whether a line opens a block HTML comment: indented under four columns, starting "<!--", with no "-->" on that line. */
function startsBlockComment(line: string): boolean {
  return indentOf(line) < 4 && line.trimStart().startsWith("<!--") && !line.includes("-->");
}

/**
 * Skips a block comment opened at `start`, through the line that closes it, blank lines included. The text after "-->"
 * on that line is parsed as a block of its own, and the lines after it start a new block, since an HTML block ends at
 * its closing line. The caller checks that a later line holds "-->" first.
 */
function skipComment(lines: string[], start: number, ctx: Ctx, blocks: Block[]): number {
  for (let j = start + 1; j < lines.length; j++) {
    const line = lines[j] ?? "";
    const at = line.indexOf("-->");
    if (at !== -1) {
      const tail = line.slice(at + 3);
      if (!isBlank(tail)) blocks.push(...parseBlocks([tail], ctx));
      return j + 1;
    }
  }
  return lines.length;
}

interface Heading {
  level: 3 | 4 | 5 | 6;
  text: string;
}

/** Whether a character is a space or a tab, the whitespace a heading line may carry around its text. */
const isHeadingSpace = (c: string): boolean => c === " " || c === "\t";

/**
 * An ATX heading: up to three spaces, then one to six hashes followed by a space or tab (or the end of the line).
 * A closing run of hashes is removed when a space or tab comes before it. The line is read by index rather than by
 * a backtracking pattern, so a long run of spaces cannot make it slow.
 */
function matchHeading(line: string): Heading | null {
  let k = 0;
  while (k < 3 && line.charAt(k) === " ") k++;
  const hashStart = k;
  while (line.charAt(k) === "#") k++;
  const hashes = k - hashStart;
  if (hashes < 1 || hashes > 6) return null;
  if (k < line.length && !isHeadingSpace(line.charAt(k))) return null;
  let end = line.length;
  while (end > k && isHeadingSpace(line.charAt(end - 1))) end--;
  let start = k;
  while (start < end && isHeadingSpace(line.charAt(start))) start++;
  let close = end;
  while (close > start && line.charAt(close - 1) === "#") close--;
  if (close < end && (close === start || isHeadingSpace(line.charAt(close - 1)))) end = close;
  // Levels move down so the page outline stays valid: # is h3, and ##### and ###### are h6.
  const level = (Math.min(hashes, 4) + 2) as 3 | 4 | 5 | 6;
  return { level, text: line.slice(start, end).trim() };
}

/**
 * A quote: the lines that start with ">", plus lazy lines. A line without ">" continues the quote only after quoted
 * paragraph text (CommonMark), so a blank line, a quoted heading or rule, or an open fence ends it.
 */
function readQuote(lines: string[], start: number, ctx: Ctx, blocks: Block[]): number {
  const inner: string[] = [];
  let i = start;
  let fence: Fence | null = null;
  let paragraph = false;
  for (; i < lines.length; i++) {
    const line = lines[i] ?? "";
    let text: string;
    if (QUOTE.test(line)) {
      text = line.replace(QUOTE, "");
      if (fence) {
        if (closesFence(text, fence)) fence = null;
        paragraph = false;
      } else {
        fence = openFence(text);
        paragraph = fence === null && !isBlank(text) && !matchHeading(text) && !RULE.test(text);
      }
    } else if (paragraph && !isBlank(line) && !startsBlock(line, ctx, true) && !SETEXT.test(line)) {
      // A setext underline cannot continue a quote lazily (CommonMark), so it starts a block outside the quote.
      text = line;
    } else break;
    inner.push(text);
  }
  blocks.push({ type: "quote", children: parseBlocks(inner, { ...ctx, quotes: ctx.quotes + 1 }) });
  return i;
}

function matchMarker(line: string): Marker | null {
  const m = MARKER.exec(line);
  if (!m) return null;
  const indent = indentOf(m[1] ?? "");
  const rest = m[5] ?? "";
  // The marker is one character for a bullet, or its digits and delimiter for an ordered item.
  const width = m[2] ? 1 : (m[3] ?? "").length + 1;
  // The spaces after the marker set the content column. Five or more of them make the text start one space after it.
  const gap = rest === "" ? 1 : line.length - rest.length - (m[1] ?? "").length - width;
  const content = indent + width + (gap >= 5 ? 1 : gap);
  if (m[2]) return { indent, ordered: false, kind: m[2], num: 1, rest, content };
  return { indent, ordered: true, kind: m[4] ?? ".", num: Number(m[3]), rest, content };
}

/**
 * A list of items with the same marker kind. An item's body is every line indented two or more columns past the
 * list's marker, plus lazy paragraph text. A blank line ends an item unless indented content follows it.
 */
function readList(lines: string[], start: number, ctx: Ctx, blocks: Block[]): number {
  const first = matchMarker(lines[start] ?? "");
  if (!first) return start + 1;
  const base = first.indent + 2;
  const items: ListItem[] = [];
  let i = start;
  while (i < lines.length) {
    const mk = matchMarker(lines[i] ?? "");
    if (!mk || mk.ordered !== first.ordered || mk.kind !== first.kind || mk.indent >= base) break;
    const task = TASK.exec(mk.rest);
    const checked = task ? task[1] !== " " : null;
    const body: string[] = [];
    // The fence this item's body has open, if any. While it is open, a line less indented than the item cannot continue the item.
    let fence: Fence | null = null;
    const add = (text: string): void => {
      body.push(text);
      if (fence) {
        if (closesFence(text, fence)) fence = null;
      } else fence = openFence(text);
    };
    add(task ? mk.rest.slice(task[0].length) : mk.rest);
    i++;
    while (i < lines.length) {
      const line = lines[i] ?? "";
      if (isBlank(line)) {
        let j = i;
        while (j < lines.length && isBlank(lines[j] ?? "")) j++;
        if (j < lines.length && indentOf(lines[j] ?? "") >= base) {
          for (let k = i; k < j; k++) add("");
          i = j;
          continue;
        }
        i = j;
        break;
      }
      if (indentOf(line) >= base) add(stripIndent(line, mk.content));
      else if (!fence && (body[body.length - 1] ?? "") !== "" && !startsBlock(line, ctx, false) && !SETEXT.test(line))
        add(line.trimStart());
      else break;
      i++;
    }
    items.push({ checked, children: parseBlocks(body, { ...ctx, lists: ctx.lists + 1 }) });
  }
  blocks.push({ type: "list", ordered: first.ordered, start: first.num, items });
  return i;
}

/** A setext underline: a run of "=" (the first level, shown as h3) or of "-" (the second, shown as h4), up to three spaces in. */
const SETEXT = /^ {0,3}(?:(=+)|-+)[ \t]*$/;

function readParagraph(lines: string[], start: number, ctx: Ctx, blocks: Block[]): number {
  const parts = [(lines[start] ?? "").trimStart()];
  let i = start + 1;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (isBlank(line)) break;
    const underline = SETEXT.exec(line);
    if (underline) {
      // The paragraph's lines under an underline are a heading, which is h3 under === and h4 under ---.
      blocks.push({ type: "heading", level: underline[1] ? 3 : 4, children: parseInlines(parts.join("\n").trimEnd(), ctx.budget) });
      return i + 1;
    }
    if (startsBlock(line, ctx, true) || (indentOf(line) < 4 && isTableStart(lines, i))) break;
    parts.push(line.trimStart());
    i++;
  }
  blocks.push({ type: "paragraph", children: parseInlines(parts.join("\n").trimEnd(), ctx.budget) });
  return i;
}

/** Cells of a pipe row: outer pipes are optional, \| is a literal pipe, and cells are trimmed. */
function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells: string[] = [];
  let cell = "";
  for (let k = 0; k < s.length; k++) {
    const ch = s.charAt(k);
    if (ch === "\\" && s.charAt(k + 1) === "|") {
      cell += "|";
      k++;
    } else if (ch === "|") {
      cells.push(cell.trim());
      cell = "";
    } else cell += ch;
  }
  cells.push(cell.trim());
  return cells;
}

/** Alignments from a delimiter row such as | :--- | :---: | ---: |, or null when the line is not one. */
function delimiterAlignments(line: string): Align[] | null {
  const out: Align[] = [];
  for (const cell of splitRow(line)) {
    if (!/^:?-+:?$/.test(cell)) return null;
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    out.push(left && right ? "center" : right ? "right" : left ? "left" : null);
  }
  return out;
}

function isTableStart(lines: string[], i: number): boolean {
  const header = lines[i] ?? "";
  const delimiter = lines[i + 1] ?? "";
  if (!header.includes("|") || !delimiter.includes("|")) return false;
  const align = delimiterAlignments(delimiter);
  return align !== null && align.length === splitRow(header).length;
}

function fitRow(cells: string[], width: number): string[] {
  return Array.from({ length: width }, (_, k) => cells[k] ?? "");
}

function readTable(lines: string[], start: number, ctx: Ctx, blocks: Block[]): number {
  const align = delimiterAlignments(lines[start + 1] ?? "") ?? [];
  const cells = (line: string): Inline[][] => fitRow(splitRow(line), align.length).map((cell) => parseInlines(cell, ctx.budget));
  const head = cells(lines[start] ?? "");
  const rows: Inline[][][] = [];
  let i = start + 2;
  while (i < lines.length && !isBlank(lines[i] ?? "") && !startsBlock(lines[i] ?? "", ctx, false)) {
    rows.push(cells(lines[i] ?? ""));
    i++;
  }
  blocks.push({ type: "table", align, head, rows });
  return i;
}

// ---------------------------------------------------------------- inline

/** A delimiter run of *, _ or ~ (the link-free part of the emphasis algorithm). */
interface Run {
  char: string;
  /** Characters not yet used by a match. */
  count: number;
  readonly orig: number;
  readonly canOpen: boolean;
  readonly canClose: boolean;
  prev: number;
  next: number;
}

interface Match {
  opener: number;
  closer: number;
  use: number;
  type: "strong" | "emphasis" | "strike";
  char: string;
}

type Tok = { t: "text"; value: string } | { t: "node"; node: Inline } | { t: "run"; run: number };

type Ev = { t: "text"; value: string } | { t: "node"; node: Inline } | { t: "open" | "close"; id: number };

function parseInlines(src: string, budget: Budget, inLink = false, nest = 0): Inline[] {
  const toks: Tok[] = [];
  const runs: Run[] = [];
  const findBacktick = backtickFinder(src);
  const brackets = matchBrackets(src, findBacktick);
  let text = "";
  let i = 0;
  /** Once a "<!--" has no end, no later one has one either, so the search is not repeated. */
  let unclosedComment = false;
  const flush = (): void => {
    if (text !== "") toks.push({ t: "text", value: text });
    text = "";
  };
  const add = (node: Inline): void => {
    flush();
    toks.push({ t: "node", node });
  };
  while (i < src.length) {
    const ch = src.charAt(i);
    if (ch === "\\") {
      const next = src.charAt(i + 1);
      if (ASCII_PUNCT.test(next)) {
        text += next;
        i += 2;
      } else if (next === "\n") {
        add({ type: "break" });
        i += 2;
      } else {
        text += ch;
        i++;
      }
    } else if (ch === "\n") {
      add({ type: "break" });
      i++;
    } else if (ch === "`") {
      const n = runLength(src, i);
      const close = findBacktick(i + n, n);
      if (close === -1) {
        text += "`".repeat(n);
        i += n;
      } else {
        add({ type: "code", value: codeText(src.slice(i + n, close)) });
        i = close + n;
      }
    } else if (nest < MAX_LABEL_DEPTH && (ch === "[" || (ch === "!" && src.charAt(i + 1) === "["))) {
      const image = ch === "!";
      // Links do not nest, and an image inside a link label is shown as its alt text.
      const link = inLink && !image ? null : readLink(src, image ? i + 1 : i, brackets, nest, budget);
      if (!link) {
        text += ch;
        i++;
      } else {
        i = link.end;
        const href = safeHref(link.url);
        if (!image) {
          if (href) add({ type: "link", href, children: link.children });
          else link.children.forEach((child) => add(child));
        } else {
          const alt = plainText(link.children) || link.url;
          if (inLink || !href) text += alt;
          else add({ type: "link", href, children: [{ type: "text", value: alt }] });
        }
      }
    } else if (ch === "*" || ch === "_" || ch === "~") {
      let j = i;
      while (src.charAt(j) === ch) j++;
      const count = j - i;
      // Strikethrough is only ~~ (a single tilde stays text).
      if (ch === "~" && count !== 2) text += src.slice(i, j);
      else {
        const before = src.charAt(i - 1);
        const after = src.charAt(j);
        const [left, right] = flanking(before, after);
        // An underscore opens or closes only at a word edge, so snake_case_names stay as written.
        const canOpen = ch === "_" ? left && (!right || isPunct(before)) : left;
        const canClose = ch === "_" ? right && (!left || isPunct(after)) : right;
        flush();
        toks.push({ t: "run", run: runs.length });
        runs.push({ char: ch, count, orig: count, canOpen, canClose, prev: -1, next: -1 });
      }
      i = j;
    } else if (ch === "<" && !unclosedComment && src.startsWith("<!--", i)) {
      // An HTML comment is removed. A comment with no end stays text, as does every "<!--" after it.
      const end = src.indexOf("-->", i + 4);
      if (end === -1) {
        unclosedComment = true;
        text += ch;
        i++;
      } else i = end + 3;
    } else {
      const ref = ch === "&" ? referenceAt(src, i) : null;
      const auto = !inLink && (ch === "<" || ch === "h" || ch === "H") ? autoLinkAt(src, i) : null;
      if (ref) {
        text += ref.value;
        i += ref.length;
      } else if (auto) {
        add({ type: "link", href: auto.href, children: [{ type: "text", value: auto.url }] });
        i += auto.length;
      } else {
        text += ch;
        i++;
      }
    }
  }
  flush();
  return buildInlines(toks, runs, matchRuns(runs));
}

function runLength(src: string, from: number): number {
  const ch = src.charAt(from);
  let n = 0;
  while (ch !== "" && src.charAt(from + n) === ch) n++;
  return n;
}

/**
 * The search for the next backtick run of exactly n backticks at or after `from`, or -1, for one inline source. The
 * runs are indexed by length on first use, so each search is a binary search. A scan per unmatched run would repeat
 * over the rest of the source each time.
 */
function backtickFinder(src: string): (from: number, n: number) => number {
  let runs: Map<number, number[]> | null = null;
  return (from, n) => {
    const first = src.indexOf("`", from);
    if (first === -1) return -1;
    // The run at `from` is measured from `from`, as a scan would measure it.
    const firstLength = runLength(src, first);
    if (firstLength === n) return first;
    const starts = (runs ?? (runs = indexRuns(src))).get(n) ?? [];
    // A run that begins after the first run's end is the only kind that can match.
    const after = first + firstLength;
    let lo = 0;
    let hi = starts.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((starts[mid] ?? 0) < after) lo = mid + 1;
      else hi = mid;
    }
    return starts[lo] ?? -1;
  };
}

/** The start of every backtick run in `src`, grouped by the run's length. */
function indexRuns(src: string): Map<number, number[]> {
  const runs = new Map<number, number[]>();
  let j = src.indexOf("`");
  while (j !== -1) {
    const length = runLength(src, j);
    const starts = runs.get(length);
    if (starts) starts.push(j);
    else runs.set(length, [j]);
    j = src.indexOf("`", j + length);
  }
  return runs;
}

/** Code span contents: line endings become spaces, and one space is stripped from each end when both are present. */
function codeText(raw: string): string {
  const s = raw.replace(/\n/g, " ");
  return s.length >= 2 && s.startsWith(" ") && s.endsWith(" ") && s.trim() !== "" ? s.slice(1, -1) : s;
}

/** Open bracket index to its matching close bracket, skipping escapes and code spans. */
function matchBrackets(src: string, findBacktick: (from: number, n: number) => number): Map<number, number> {
  const pairs = new Map<number, number>();
  const open: number[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src.charAt(i);
    if (ch === "\\") i += 2;
    else if (ch === "`") {
      const n = runLength(src, i);
      const close = findBacktick(i + n, n);
      i = close === -1 ? i + n : close + n;
    } else {
      if (ch === "[") open.push(i);
      else if (ch === "]") {
        const o = open.pop();
        if (o !== undefined) pairs.set(o, i);
      }
      i++;
    }
  }
  return pairs;
}

function readLink(
  src: string,
  open: number,
  brackets: Map<number, number>,
  nest: number,
  budget: Budget,
): { end: number; url: string; children: Inline[] } | null {
  const close = brackets.get(open);
  if (close === undefined || src.charAt(close + 1) !== "(") return null;
  const dest = readDestination(src, close + 2, budget);
  if (!dest) return null;
  return { end: dest.end, url: dest.url, children: parseInlines(src.slice(open + 1, close), budget, true, nest + 1) };
}

function skipSpace(src: string, from: number): number {
  let j = from;
  while (j < src.length && /[ \t\n]/.test(src.charAt(j))) j++;
  return j;
}

/**
 * A link destination (plain or in angle brackets) with an optional title, up to the closing parenthesis. Each scan reads
 * at most MAX_URL characters, and the characters read come out of the parse's budget. Once that is spent, no destination
 * is read, so later "](" candidates stay text. A scan that has started is finished.
 */
function readDestination(src: string, from: number, budget: Budget): { url: string; end: number } | null {
  if (budget.left <= 0) return null;
  let j = skipSpace(src, from);
  let url: string;
  if (src.charAt(j) === "<") {
    const window = src.slice(j + 1, j + 2 + MAX_URL);
    const at = window.indexOf(">");
    budget.left -= at === -1 ? window.length : at + 1;
    if (at === -1 || /[<\n]/.test(window.slice(0, at))) return null;
    url = window.slice(0, at);
    j += at + 2;
  } else {
    const start = j;
    let depth = 0;
    while (j < src.length && j - start <= MAX_URL) {
      const c = src.charAt(j);
      if (c === "\\" && ASCII_PUNCT.test(src.charAt(j + 1))) {
        j += 2;
        continue;
      }
      if (/\s/.test(c) || (c === ")" && depth === 0)) break;
      if (c === "(") depth++;
      else if (c === ")") depth--;
      j++;
    }
    budget.left -= j - start;
    if (j - start > MAX_URL) return null;
    url = src.slice(start, j);
  }
  let k = skipSpace(src, j);
  const opener = src.charAt(k);
  if (k > j && (opener === '"' || opener === "'" || opener === "(")) {
    const title = src.slice(k + 1, k + 1 + MAX_URL);
    const e = title.indexOf(opener === "(" ? ")" : opener);
    budget.left -= e === -1 ? title.length : e + 1;
    if (e === -1) return null;
    k = skipSpace(src, k + e + 2);
  }
  if (src.charAt(k) !== ")") return null;
  return { url: url.replace(/\\([!-\/:-@[-`{-~])/g, "$1").trim(), end: k + 1 };
}

/** An autolink (<https://...>) or a bare https URL starting at `i`, or null. */
function autoLinkAt(src: string, i: number): { url: string; href: string; length: number } | null {
  if (src.charAt(i) === "<") {
    AUTOLINK.lastIndex = i;
    const m = AUTOLINK.exec(src);
    const url = m?.[1];
    const href = url ? safeHref(url) : null;
    return m && url && href ? { url, href, length: m[0].length } : null;
  }
  if (/[A-Za-z0-9]/.test(src.charAt(i - 1))) return null;
  BARE_URL.lastIndex = i;
  const m = BARE_URL.exec(src);
  if (!m) return null;
  // Trailing punctuation is not part of the URL, and a closing parenthesis only when it is unbalanced. The parentheses
  // are counted once, and only trailing ones are removed, so the trim takes one pass however long the URL is.
  const raw = m[0];
  let opens = 0;
  let closes = 0;
  for (const c of raw) {
    if (c === "(") opens++;
    else if (c === ")") closes++;
  }
  let end = raw.length;
  while (end > 0) {
    const c = raw.charAt(end - 1);
    if (".,;:!?*_~".includes(c)) end--;
    else if (c === ")" && closes > opens) {
      end--;
      closes--;
    } else break;
  }
  const url = raw.slice(0, end);
  const href = /^https?:\/\/./i.test(url) ? safeHref(url) : null;
  return href ? { url, href, length: url.length } : null;
}

/** The named character references that are decoded. Any other name is kept as written. */
const NAMED_REFERENCES = new Map<string, string>([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["copy", "©"],
  ["reg", "®"],
  ["trade", "™"],
  ["hellip", "…"],
  ["mdash", "—"],
  ["ndash", "–"],
  ["lsquo", "‘"],
  ["rsquo", "’"],
  ["ldquo", "“"],
  ["rdquo", "”"],
  ["times", "×"],
  ["divide", "÷"],
  ["euro", "€"],
  ["pound", "£"],
  ["yen", "¥"],
  ["cent", "¢"],
  ["sect", "§"],
  ["para", "¶"],
  ["deg", "°"],
  ["plusmn", "±"],
  ["middot", "·"],
  ["bull", "•"],
  ["larr", "←"],
  ["rarr", "→"],
  ["uarr", "↑"],
  ["darr", "↓"],
  ["laquo", "«"],
  ["raquo", "»"],
  ["nbsp", " "],
]);
/** &name;, &#NN; (up to seven digits) or &#xHH; (up to six hex digits). */
const REFERENCE = /&(?:#([0-9]{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z][A-Za-z0-9]{0,31}));/y;

/** The text a character reference stands for, or null when it is not one. The value is text: it is never markup. */
function referenceAt(src: string, i: number): { value: string; length: number } | null {
  REFERENCE.lastIndex = i;
  const m = REFERENCE.exec(src);
  if (!m) return null;
  const decimal = m[1];
  const hex = m[2];
  let value: string | undefined;
  if (decimal !== undefined) value = codePointText(Number.parseInt(decimal, 10));
  else if (hex !== undefined) value = codePointText(Number.parseInt(hex, 16));
  else value = NAMED_REFERENCES.get(m[3] ?? "");
  return value === undefined ? null : { value, length: m[0].length };
}

/** A numeric reference's text. Zero, surrogates and values past U+10FFFF become U+FFFD, as CommonMark says. */
function codePointText(code: number): string {
  return code === 0 || (code >= 0xd800 && code <= 0xdfff) || code > 0x10ffff ? "�" : String.fromCodePoint(code);
}

/** Plain text of inline nodes, used for image alt text. */
function plainText(nodes: Inline[]): string {
  return nodes
    .map((node) => {
      if (node.type === "text" || node.type === "code") return node.value;
      if (node.type === "break") return " ";
      return plainText(node.children);
    })
    .join("");
}

const isSpace = (c: string): boolean => c === "" || /\s/.test(c);
const isPunct = (c: string): boolean => c !== "" && /[\p{P}\p{S}]/u.test(c);

/** Left- and right-flanking: whether a delimiter run can open and close, by the characters around it. */
function flanking(before: string, after: string): [boolean, boolean] {
  const left = !isSpace(after) && (!isPunct(after) || isSpace(before) || isPunct(before));
  const right = !isSpace(before) && (!isPunct(before) || isSpace(after) || isPunct(after));
  return [left, right];
}

/** The position of each delimiter run's match (the CommonMark "process emphasis" rules, on a linked list). */
function matchRuns(runs: Run[]): Match[] {
  const matches: Match[] = [];
  // Searches for an opener stop at the last position already searched for the same kind of closer.
  const bottom: number[] = new Array<number>(18).fill(-1);
  runs.forEach((run, k) => {
    run.prev = k - 1;
    run.next = k + 1 < runs.length ? k + 1 : -1;
  });
  const unlink = (k: number): void => {
    const run = runs[k];
    if (!run) return;
    const before = runs[run.prev];
    const after = runs[run.next];
    if (before) before.next = run.next;
    if (after) after.prev = run.prev;
  };
  let closer = runs.length > 0 ? 0 : -1;
  while (closer !== -1) {
    const c = runs[closer];
    if (!c) break;
    if (!c.canClose) {
      closer = c.next;
      continue;
    }
    const bucket = bucketOf(c);
    const floor = bottom[bucket] ?? -1;
    let found = -1;
    for (let o = c.prev; o !== -1 && o !== floor; o = runs[o]?.prev ?? -1) {
      const r = runs[o];
      if (r && r.char === c.char && r.canOpen && r.count > 0 && !oddMatch(r, c)) {
        found = o;
        break;
      }
    }
    if (found === -1) {
      bottom[bucket] = c.prev;
      const next = c.next;
      if (!c.canOpen) unlink(closer);
      closer = next;
      continue;
    }
    const opener = runs[found];
    if (!opener) break;
    const use = c.char === "~" || (c.count >= 2 && opener.count >= 2) ? 2 : 1;
    opener.count -= use;
    c.count -= use;
    matches.push({ opener: found, closer, use, type: c.char === "~" ? "strike" : use === 2 ? "strong" : "emphasis", char: c.char });
    // Runs between the pair can no longer match, so they drop out of the list.
    opener.next = closer;
    c.prev = found;
    if (opener.count === 0) unlink(found);
    if (c.count === 0) {
      const next = c.next;
      unlink(closer);
      closer = next;
    }
  }
  return matches;
}

function bucketOf(run: Run): number {
  const kind = run.char === "*" ? 0 : run.char === "_" ? 1 : 2;
  return (kind * 2 + (run.canOpen ? 1 : 0)) * 3 + (run.orig % 3);
}

function oddMatch(opener: Run, closer: Run): boolean {
  return (opener.canClose || closer.canOpen) && (opener.orig + closer.orig) % 3 === 0 && !(opener.orig % 3 === 0 && closer.orig % 3 === 0);
}

function wrap(type: Match["type"], children: Inline[]): Inline {
  if (type === "strong") return { type: "strong", children };
  if (type === "strike") return { type: "strike", children };
  return { type: "emphasis", children };
}

function addText(into: Inline[], value: string): void {
  if (value === "") return;
  const last = into[into.length - 1];
  if (last && last.type === "text") last.value += value;
  else into.push({ type: "text", value });
}

/**
 * Builds the inline tree. A run's characters, left to right, are: the closing tags of the matches it closes (in
 * the order made), its unused characters, then the opening tags of the matches it opens (in reverse order), so the
 * tags nest. Tags beyond the depth limit stay as text.
 */
function buildInlines(toks: Tok[], runs: Run[], matches: Match[]): Inline[] {
  const opens: number[][] = runs.map(() => []);
  const closes: number[][] = runs.map(() => []);
  matches.forEach((m, id) => {
    opens[m.opener]?.push(id);
    closes[m.closer]?.push(id);
  });
  const events: Ev[] = [];
  for (const tok of toks) {
    if (tok.t === "text") events.push({ t: "text", value: tok.value });
    else if (tok.t === "node") events.push({ t: "node", node: tok.node });
    else {
      const run = runs[tok.run];
      if (!run) continue;
      for (const id of closes[tok.run] ?? []) events.push({ t: "close", id });
      if (run.count > 0) events.push({ t: "text", value: run.char.repeat(run.count) });
      for (const id of [...(opens[tok.run] ?? [])].reverse()) events.push({ t: "open", id });
    }
  }

  interface Frame {
    id: number;
    match: Match;
    children: Inline[];
    literal: boolean;
  }
  const root: Inline[] = [];
  const frames: Frame[] = [];
  let depth = 0;
  const current = (): Inline[] => frames[frames.length - 1]?.children ?? root;
  for (const ev of events) {
    if (ev.t === "text") addText(current(), ev.value);
    else if (ev.t === "node") current().push(ev.node);
    else if (ev.t === "open") {
      const match = matches[ev.id];
      if (!match) continue;
      if (depth >= MAX_EMPHASIS_DEPTH) {
        // Too deep: the tags are text, and their content joins the enclosing children.
        const into = current();
        addText(into, match.char.repeat(match.use));
        frames.push({ id: ev.id, match, children: into, literal: true });
      } else {
        frames.push({ id: ev.id, match, children: [], literal: false });
        depth++;
      }
    } else {
      const match = matches[ev.id];
      const frame = frames[frames.length - 1];
      if (!match || !frame || frame.id !== ev.id) {
        if (match) addText(current(), match.char.repeat(match.use));
        continue;
      }
      frames.pop();
      if (frame.literal) addText(current(), match.char.repeat(match.use));
      else {
        depth--;
        current().push(wrap(match.type, frame.children));
      }
    }
  }
  // Matching is balanced, so no frame should remain open. If one does, its tags show as text.
  while (frames.length > 0) {
    const frame = frames.pop();
    if (!frame || frame.literal) continue;
    const parent = current();
    addText(parent, frame.match.char.repeat(frame.match.use));
    for (const child of frame.children) parent.push(child);
  }
  return root;
}
