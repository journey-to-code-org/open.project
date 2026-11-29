// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { expectNoAxeViolations } from "../test-dom";
import { Markdown } from "./Markdown";

afterEach(cleanup);

/** A representative issue body: a heading, a list, a task list, a table, a code block, links and a quote. */
const BODY = [
  "# Plan",
  "",
  "Ship the tracker links before the notices.",
  "",
  "- Read the spec",
  "- Write the tests",
  "",
  "Done so far:",
  "",
  "- [x] Write the parser",
  "- [ ] Ship the table",
  "",
  "## Details",
  "",
  "| Name | Count |",
  "| :--- | ---: |",
  "| Parser | 3 |",
  "",
  "```ts",
  "const ok = true;",
  "```",
  "",
  "See [the spec](https://example.com/spec) and [click me](javascript:alert(1)).",
  "",
  "> Quoted note",
].join("\n");

describe("Markdown on an issue body", () => {
  it("renders each block type with no axe violations", async () => {
    const { container } = render(<Markdown text={BODY} />);
    screen.getByRole("heading", { level: 3, name: "Plan" });
    expect(screen.getAllByRole("list")).toHaveLength(2);
    expect(container.querySelector("pre code.language-ts")?.textContent).toBe("const ok = true;");
    expect(container.querySelector("blockquote")?.textContent).toContain("Quoted note");
    await expectNoAxeViolations(container);
  });

  it("names each task checkbox by its text, with the checked state and disabled", () => {
    render(<Markdown text={BODY} />);
    expect(screen.getByRole("checkbox", { name: "Write the parser" })).toHaveProperty("checked", true);
    expect(screen.getByRole("checkbox", { name: "Ship the table" })).toHaveProperty("checked", false);
    expect(screen.getByRole("checkbox", { name: "Ship the table" })).toHaveProperty("disabled", true);
  });

  it("gives every table header cell scope col", () => {
    render(<Markdown text={BODY} />);
    const headers = screen.getAllByRole("columnheader");
    expect(headers.map((cell) => cell.getAttribute("scope"))).toEqual(["col", "col"]);
  });

  it("opens a safe link in a new tab with noopener noreferrer", () => {
    render(<Markdown text={BODY} />);
    const link = screen.getByRole("link", { name: "the spec" });
    expect(link.getAttribute("href")).toBe("https://example.com/spec");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("keeps a javascript: link as plain text, with no anchor", () => {
    const { container } = render(<Markdown text={BODY} />);
    expect(screen.queryByRole("link", { name: "click me" })).toBeNull();
    expect(container.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(container.textContent).toContain("click me");
  });
});
