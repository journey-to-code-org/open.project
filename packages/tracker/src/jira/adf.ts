// Jira Document Format (ADF) to plain text, and plain text to ADF. Jira REST v3 sends ticket descriptions as ADF and
// takes comments as ADF (ADR 0012, D-g). Marks (bold, links) are dropped; the words stay.
import { asRecord, stringOrNull, type JsonRecord } from "./json";

export interface AdfNode {
  type: string;
  text?: string;
  attrs?: Record<string, unknown>;
  content?: AdfNode[];
}

export interface AdfDoc {
  type: "doc";
  version: 1;
  content: AdfNode[];
}

/** Deeper nesting is cut off, so a hostile payload cannot exhaust the stack. */
const MAX_DEPTH = 50;

/** Blocks that end with one newline. Paragraphs end with a blank line instead. */
const LINE_BLOCKS = new Set([
  "heading",
  "blockquote",
  "codeBlock",
  "listItem",
  "bulletList",
  "orderedList",
  "tableRow",
  "tableCell",
  "tableHeader",
]);

/** Plain text for an ADF value. Anything that is not an object gives "". */
export function adfToText(adf: unknown): string {
  return (
    render(adf, 0)
      .replace(/\r\n?/g, "\n")
      // Nested blocks would otherwise stack their separators into long runs of blank lines.
      .replace(/\n{3,}/g, "\n\n")
      .trim()
  );
}

function render(node: unknown, depth: number): string {
  if (depth > MAX_DEPTH) return "";
  const record = asRecord(node);
  if (!record) return "";
  const type = typeof record.type === "string" ? record.type : "";
  const attrs = asRecord(record.attrs);
  switch (type) {
    case "text":
      return typeof record.text === "string" ? record.text : "";
    case "hardBreak":
      return "\n";
    case "mention":
      return mentionText(attrs);
    case "emoji":
    case "status":
      return stringOrNull(attrs?.text) ?? "";
    case "inlineCard":
    case "blockCard":
    case "link":
      return stringOrNull(attrs?.url) ?? stringOrNull(attrs?.href) ?? children(record, depth);
    case "paragraph":
      return `${children(record, depth)}\n\n`;
    default:
      return LINE_BLOCKS.has(type) ? `${children(record, depth)}\n` : children(record, depth);
  }
}

function mentionText(attrs: JsonRecord | null): string {
  const label = stringOrNull(attrs?.text);
  if (label) return label;
  const id = stringOrNull(attrs?.id);
  return id ? `@${id}` : "";
}

function children(record: JsonRecord, depth: number): string {
  const content = record.content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const child of content) out += render(child, depth + 1);
  return out;
}

/** ADF for plain text. Blank lines split paragraphs; a single newline inside one becomes a hard break. */
export function textToAdf(text: string): AdfDoc {
  const paragraphs = text
    .replace(/\r\n?/g, "\n")
    .trim()
    .split(/\n(?:[ \t]*\n)+/)
    .filter((paragraph) => paragraph !== "");
  // An empty description still gives Jira a valid document: one empty paragraph, with no content key.
  return {
    type: "doc",
    version: 1,
    content: paragraphs.length > 0 ? paragraphs.map(paragraphNode) : [{ type: "paragraph" }],
  };
}

function paragraphNode(paragraph: string): AdfNode {
  const content: AdfNode[] = [];
  paragraph.split("\n").forEach((line, index) => {
    if (index > 0) content.push({ type: "hardBreak" });
    if (line !== "") content.push({ type: "text", text: line });
  });
  return content.length > 0 ? { type: "paragraph", content } : { type: "paragraph" };
}
