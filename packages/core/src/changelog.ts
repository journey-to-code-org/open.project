// CHANGELOG.md and package.json helpers in the potomac-hq layout (DESIGN.md 3.1 and 4.1): "## [Unreleased]" and
// "## [x.y.z] - date" headings with list items under them.
//
// Reading a section and deciding whether it has entries follows potomac-hq's tools/release/changelog.mjs exactly
// (section and hasEntries), because its check.mjs is the gate CI runs:
// - a section starts at the first line that begins with "## [name]" and ends before the next line that begins
//   with "## [" (other "## " headings stay inside the section);
// - the body is the lines in between, joined with "\n" and trimmed;
// - the section has entries when the body matches /^\s*[-*] /m: a "- " or "* " item, indented or not.

const UNRELEASED = "Unreleased";

/** check.mjs's bullet test (changelog.mjs hasEntries), unchanged. */
const ENTRY = /^\s*[-*] /m;

/** Accepts "## [1.2.3]", "[1.2.3]", "1.2.3" or "Unreleased" and returns the "## [name]" prefix changelog.mjs looks for. */
function headingPrefix(heading: string): string {
  const trimmed = heading.trim();
  if (trimmed.startsWith("## ")) return trimmed;
  if (trimmed.startsWith("[")) return `## ${trimmed}`;
  return `## [${trimmed}]`;
}

/** The first line at or after `start + 1` that begins with "## [", or the end of the file (changelog.mjs section). */
function sectionEnd(lines: string[], start: number): number {
  const end = lines.findIndex((line, i) => i > start && line.startsWith("## ["));
  return end === -1 ? lines.length : end;
}

/**
 * changelog.mjs section(): the trimmed body under the first line that begins with `heading` ("## [name]"), or
 * null when no line does. The text is split on LF only, as there, so CRLF files keep their CR until the trim.
 */
export function changelogSection(md: string, heading: string): string | null {
  const lines = md.split("\n");
  const prefix = headingPrefix(heading);
  const start = lines.findIndex((line) => line.startsWith(prefix));
  if (start === -1) return null;
  return lines.slice(start + 1, sectionEnd(lines, start)).join("\n").trim();
}

/** changelog.mjs hasEntries(): a section body with at least one "- " or "* " list item. */
export function hasChangelogEntries(body: string | null): boolean {
  return body !== null && ENTRY.test(body);
}

/**
 * The list items under "## [Unreleased]", without their marker, in the order they appear. An item counts exactly
 * when check.mjs would count it (see hasChangelogEntries); items with no text after the marker are left out.
 */
export function unreleasedEntries(md: string): string[] {
  const body = changelogSection(md, UNRELEASED);
  if (body === null) return [];
  const out: string[] = [];
  for (const match of body.matchAll(/^\s*[-*] (.*)$/gm)) {
    const text = (match[1] ?? "").trim();
    if (text !== "") out.push(text);
  }
  return out;
}

/** True when the section headed by `heading` has at least one entry, exactly as check.mjs decides. A missing section is false. */
export function sectionHasEntries(md: string, heading: string): boolean {
  return hasChangelogEntries(changelogSection(md, heading));
}

/** Index of the "## [Unreleased]" heading line for inserts, matched as changelog.mjs does (prefix), or -1. */
function unreleasedIndex(lines: string[]): number {
  const prefix = headingPrefix(UNRELEASED);
  return lines.findIndex((line) => line.startsWith(prefix));
}

/**
 * Appends "- <line>" as the last bullet under "## [Unreleased]". An empty section gets the bullet directly
 * under its heading. Throws when the heading is missing, or when the line has a line break or starts with
 * "#" or "[" (the route refuses these too; DESIGN.md 5.6).
 */
export function insertUnreleasedLine(md: string, line: string): string {
  if (/[\r\n]/.test(line)) throw new Error("A changelog line must be one line");
  const text = line.trim();
  if (text === "") throw new Error("A changelog line may not be empty");
  if (text.startsWith("#") || text.startsWith("[")) throw new Error("A changelog line may not start with # or [");

  const eol = md.includes("\r\n") ? "\r\n" : "\n";
  const lines = md.split(/\r?\n/);
  const start = unreleasedIndex(lines);
  if (start < 0) throw new Error("CHANGELOG has no ## [Unreleased] heading");
  const end = sectionEnd(lines, start);

  let lastBullet = -1;
  for (let i = start + 1; i < end; i++) {
    if (/^\s*[-*] /.test(lines[i] ?? "")) lastBullet = i;
  }
  const bullet = `- ${text}`;
  if (lastBullet >= 0) {
    lines.splice(lastBullet + 1, 0, bullet);
  } else {
    let at = start + 1;
    if (lines[at] === "") at++;
    lines.splice(at, 0, bullet, "");
  }
  return lines.join(eol);
}

/** The "version" field of a package.json. Throws on invalid JSON or a missing version. */
export function versionOf(packageJson: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(packageJson);
  } catch {
    throw new Error("package.json is not valid JSON");
  }
  const version = (parsed as { version?: unknown } | null)?.version;
  if (typeof version !== "string" || version.trim() === "") throw new Error("package.json has no version");
  return version;
}
