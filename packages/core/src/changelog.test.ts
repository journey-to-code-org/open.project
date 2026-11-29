import { describe, expect, it } from "vitest";
import { changelogSection, hasChangelogEntries, insertUnreleasedLine, sectionHasEntries, unreleasedEntries, versionOf } from "./changelog";

// A fixture in the potomac-hq layout: "## [Unreleased]" and "## [x.y.z] - date" headings with "- " bullets.
const CHANGELOG = [
  "# Changelog",
  "",
  "## [Unreleased]",
  "",
  "- Add the export button",
  "- Fix the login redirect",
  "",
  "## [1.2.0] - 2026-11-01",
  "",
  "- Ship the board",
  "",
  "## [1.1.0] - 2026-10-01",
  "",
  "- Earlier work",
  "",
].join("\n");

describe("unreleasedEntries", () => {
  it("returns the bullets under Unreleased without the marker", () => {
    expect(unreleasedEntries(CHANGELOG)).toEqual(["Add the export button", "Fix the login redirect"]);
  });

  it("returns nothing when Unreleased is empty, and when the heading is missing", () => {
    expect(unreleasedEntries("# Changelog\n\n## [Unreleased]\n\n## [1.0.0] - 2026-01-01\n\n- Shipped\n")).toEqual([]);
    expect(unreleasedEntries("# Changelog\n\n## [1.0.0] - 2026-01-01\n\n- Shipped\n")).toEqual([]);
  });

  it("does not read bullets from the next version section", () => {
    expect(unreleasedEntries(CHANGELOG)).not.toContain("Ship the board");
  });
});

describe("sectionHasEntries", () => {
  it("finds a version section by its full heading, its number, or its bracketed number", () => {
    expect(sectionHasEntries(CHANGELOG, "## [1.2.0]")).toBe(true);
    expect(sectionHasEntries(CHANGELOG, "[1.2.0]")).toBe(true);
    expect(sectionHasEntries(CHANGELOG, "1.1.0")).toBe(true);
  });

  it("reads Unreleased as its own section", () => {
    expect(sectionHasEntries(CHANGELOG, "Unreleased")).toBe(true);
    expect(sectionHasEntries("## [Unreleased]\n\n## [1.0.0]\n\n- x\n", "Unreleased")).toBe(false);
  });

  it("is false for a section that is missing, and for a section with no bullets", () => {
    expect(sectionHasEntries(CHANGELOG, "9.9.9")).toBe(false);
    expect(sectionHasEntries("## [1.0.0] - 2026-01-01\n\nNo bullets here\n", "1.0.0")).toBe(false);
  });

  it("does not match a version that only shares a prefix", () => {
    expect(sectionHasEntries(CHANGELOG, "1.2")).toBe(false);
  });
});

// potomac-hq tools/release/changelog.mjs, copied verbatim (types added): the reference check.mjs runs in CI.
function refSection(text: string, name: string): string | null {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line.startsWith(`## [${name}]`));
  if (start === -1) return null;
  let end = lines.findIndex((line, i) => i > start && line.startsWith("## ["));
  if (end === -1) end = lines.length;
  return lines.slice(start + 1, end).join("\n").trim();
}
function refHasEntries(body: string | null): boolean {
  return body !== null && /^\s*[-*] /m.test(body);
}

describe("parity with potomac-hq check.mjs", () => {
  const fixtures: Record<string, string> = {
    dash: "## [Unreleased]\n\n- Add x\n\n## [1.0.0] - 2026-01-01\n\n- Shipped\n",
    star: "## [Unreleased]\n\n* Add x\n\n## [1.0.0]\n\n* Shipped\n",
    indented: "## [Unreleased]\n\n  - Nested only\n\n## [1.0.0]\n\n\t* Tabbed\n",
    noSpace: "## [Unreleased]\n\n-No space\n*No space\n\n## [1.0.0]\n\n+ plus\n",
    otherHeading: "## [1.0.0] - 2026-01-01\n\n## Notes\n\n- Under a non-version heading\n\n## [0.9.0]\n",
    trailingMarker: "## [Unreleased]\n\nText\n- \nMore text\n\n## [1.0.0]\n\n- \n",
    crlf: "## [Unreleased]\r\n\r\n- Windows line\r\n\r\n## [1.0.0] - 2026-01-01\r\n\r\n- Shipped\r\n",
    headingNoSpace: "## [1.0.0]- 2026-01-01\n\n- Odd heading\n## [Unreleased]\n",
    empty: "## [Unreleased]\n\n## [1.0.0]\n\nProse only\n",
    missing: "# Changelog\n",
    duplicate: "## [Unreleased]\n\n## [Unreleased]\n\n- Second copy\n",
  };
  for (const [label, text] of Object.entries(fixtures)) {
    for (const name of ["Unreleased", "1.0.0", "0.9.0", "1.0"]) {
      it(`${label}: ${name} matches check.mjs`, () => {
        expect(changelogSection(text, name)).toBe(refSection(text, name));
        expect(sectionHasEntries(text, name)).toBe(refHasEntries(refSection(text, name)));
        expect(hasChangelogEntries(changelogSection(text, name))).toBe(refHasEntries(refSection(text, name)));
      });
    }
  }

  it("lists Unreleased entries exactly when check.mjs sees some, except items with no text", () => {
    for (const [label, text] of Object.entries(fixtures)) {
      const ref = refHasEntries(refSection(text, "Unreleased"));
      // An item with nothing after its marker counts for the gate but has no text to list.
      if (label === "trailingMarker") expect([ref, unreleasedEntries(text)]).toEqual([true, []]);
      else expect(unreleasedEntries(text).length > 0, label).toBe(ref);
    }
  });

  it("accepts * and indented items, and keeps a non-version ## heading inside the section", () => {
    expect(sectionHasEntries(fixtures.star!, "Unreleased")).toBe(true);
    expect(sectionHasEntries(fixtures.indented!, "Unreleased")).toBe(true);
    expect(sectionHasEntries(fixtures.indented!, "1.0.0")).toBe(true);
    expect(sectionHasEntries(fixtures.otherHeading!, "1.0.0")).toBe(true);
    expect(sectionHasEntries(fixtures.noSpace!, "Unreleased")).toBe(false);
    expect(sectionHasEntries(fixtures.crlf!, "1.0.0")).toBe(true);
    expect(sectionHasEntries(fixtures.headingNoSpace!, "1.0.0")).toBe(true);
    expect(unreleasedEntries(fixtures.star!)).toEqual(["Add x"]);
    expect(unreleasedEntries(fixtures.indented!)).toEqual(["Nested only"]);
    expect(unreleasedEntries(fixtures.crlf!)).toEqual(["Windows line"]);
  });
});

describe("insertUnreleasedLine", () => {
  it("appends the bullet as the last bullet under Unreleased and changes nothing else", () => {
    const updated = insertUnreleasedLine(CHANGELOG, "Add the thing");
    expect(updated).toBe(CHANGELOG.replace("- Fix the login redirect\n", "- Fix the login redirect\n- Add the thing\n"));
    expect(unreleasedEntries(updated)).toEqual(["Add the export button", "Fix the login redirect", "Add the thing"]);
  });

  it("places the bullet directly under an empty Unreleased heading, with a blank line before the next version", () => {
    const empty = "# Changelog\n\n## [Unreleased]\n\n## [1.0.0] - 2026-01-01\n\n- Shipped\n";
    expect(insertUnreleasedLine(empty, "First change")).toBe(
      "# Changelog\n\n## [Unreleased]\n\n- First change\n\n## [1.0.0] - 2026-01-01\n\n- Shipped\n",
    );
  });

  it("handles an Unreleased section at the end of the file", () => {
    expect(insertUnreleasedLine("## [Unreleased]\n", "Last")).toBe("## [Unreleased]\n\n- Last\n");
  });

  it("keeps CRLF line endings", () => {
    const crlf = "## [Unreleased]\r\n\r\n- a\r\n\r\n## [1.0.0]\r\n";
    expect(insertUnreleasedLine(crlf, "b")).toBe("## [Unreleased]\r\n\r\n- a\r\n- b\r\n\r\n## [1.0.0]\r\n");
  });

  it("throws when the Unreleased heading is missing", () => {
    expect(() => insertUnreleasedLine("# Changelog\n\n## [1.0.0]\n", "x")).toThrow("no ## [Unreleased] heading");
  });

  it("refuses a line with a line break, an empty line, or a line that starts with # or [", () => {
    expect(() => insertUnreleasedLine(CHANGELOG, "one\ntwo")).toThrow("one line");
    expect(() => insertUnreleasedLine(CHANGELOG, "one\rtwo")).toThrow("one line");
    expect(() => insertUnreleasedLine(CHANGELOG, "   ")).toThrow("may not be empty");
    expect(() => insertUnreleasedLine(CHANGELOG, "# Heading")).toThrow("may not start with # or [");
    expect(() => insertUnreleasedLine(CHANGELOG, "[link](x)")).toThrow("may not start with # or [");
  });
});

describe("versionOf", () => {
  it("reads the version field", () => {
    expect(versionOf('{"name":"potomac-hq","version":"1.2.0"}')).toBe("1.2.0");
  });

  it("throws on invalid JSON, a missing version, or a version that is not text", () => {
    expect(() => versionOf("{not json")).toThrow("not valid JSON");
    expect(() => versionOf('{"name":"x"}')).toThrow("has no version");
    expect(() => versionOf('{"version":3}')).toThrow("has no version");
    expect(() => versionOf("null")).toThrow("has no version");
  });
});
