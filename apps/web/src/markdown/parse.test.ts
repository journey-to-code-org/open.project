import { describe, expect, it } from "vitest";
import { type Block, type Inline, parseMarkdown, safeHref } from "./parse";

const t = (value: string): Inline => ({ type: "text", value });

/** The plain wording of inline nodes, with formatting and links removed. */
function flat(nodes: Inline[]): string {
  return nodes
    .map((n) => {
      if (n.type === "text" || n.type === "code") return n.value;
      if (n.type === "break") return "\n";
      return flat(n.children);
    })
    .join("");
}

/** The first block, which must be a paragraph; returns its inline children. */
function para(src: string): Inline[] {
  const [block] = parseMarkdown(src);
  if (block?.type !== "paragraph") throw new Error(`expected a paragraph for ${JSON.stringify(src)}`);
  return block.children;
}

/** The deepest nesting of strikethrough nodes. */
function strikeDepth(nodes: Inline[]): number {
  let max = 0;
  for (const n of nodes) {
    if (n.type === "strike") max = Math.max(max, 1 + strikeDepth(n.children));
    else if (n.type === "link" || n.type === "strong" || n.type === "emphasis") max = Math.max(max, strikeDepth(n.children));
  }
  return max;
}

describe("parseMarkdown: blocks", () => {
  it("parses a small document into the expected tree", () => {
    const src = "# Title\n\nSome *em* and [link](https://example.com).\n\n- one\n- two";
    expect(parseMarkdown(src)).toEqual([
      { type: "heading", level: 3, children: [t("Title")] },
      {
        type: "paragraph",
        children: [
          t("Some "),
          { type: "emphasis", children: [t("em")] },
          t(" and "),
          { type: "link", href: "https://example.com", children: [t("link")] },
          t("."),
        ],
      },
      {
        type: "list",
        ordered: false,
        start: 1,
        items: [
          { checked: null, children: [{ type: "paragraph", children: [t("one")] }] },
          { checked: null, children: [{ type: "paragraph", children: [t("two")] }] },
        ],
      },
    ]);
  });

  it("normalises CRLF and CR line endings to line breaks", () => {
    expect(parseMarkdown("a\r\nb\rc")).toEqual([{ type: "paragraph", children: [t("a"), { type: "break" }, t("b"), { type: "break" }, t("c")] }]);
  });

  it("keeps the first 200000 characters and then says the text continues on GitHub", () => {
    const blocks = parseMarkdown("a".repeat(200000) + "b");
    expect(blocks).toHaveLength(2);
    const first = blocks[0];
    expect(first?.type === "paragraph" && flat(first.children).length).toBe(200000);
    expect(blocks[1]).toEqual({ type: "paragraph", children: [t("Text continues on GitHub.")] });
  });

  it("maps # to h3 and moves the deeper levels down to h6, with closing hashes removed", () => {
    const levels = parseMarkdown("# a\n## b\n### c\n#### d\n##### e\n###### f").map((b) => (b.type === "heading" ? b.level : 0));
    expect(levels).toEqual([3, 4, 5, 6, 6, 6]);
    expect(parseMarkdown("## Title ##")).toEqual([{ type: "heading", level: 4, children: [t("Title")] }]);
  });

  it("needs a space after the hashes for a heading", () => {
    expect(parseMarkdown("#tag").map((b) => b.type)).toEqual(["paragraph"]);
  });

  it("keeps the language of a fenced block and its literal text", () => {
    expect(parseMarkdown("```ts\nconst a = *1*;\n```")).toEqual([{ type: "code", language: "ts", text: "const a = *1*;" }]);
  });

  it("closes a fence only with the same character and at least as many characters", () => {
    expect(parseMarkdown("~~~~\n```\n~~~~")).toEqual([{ type: "code", language: null, text: "```" }]);
    expect(parseMarkdown("````\nx\n```\n````")).toEqual([{ type: "code", language: null, text: "x\n```" }]);
  });

  it("runs an unclosed fence to the end", () => {
    expect(parseMarkdown("```\na\n\nb")).toEqual([{ type: "code", language: null, text: "a\n\nb" }]);
  });

  it("keeps a language only when it is a short plain word", () => {
    expect(parseMarkdown("```C++\nx\n```")).toEqual([{ type: "code", language: "c++", text: "x" }]);
    expect(parseMarkdown("``` {.py}\nx\n```")).toEqual([{ type: "code", language: null, text: "x" }]);
  });

  it("removes the opening fence's indentation from the lines of a fenced block", () => {
    expect(parseMarkdown("  ```\n  x\n    y\n  ```")).toEqual([{ type: "code", language: null, text: "x\n  y" }]);
  });

  it("nests quotes, and stops nesting after 20 levels", () => {
    expect(parseMarkdown("> a\n> > b")).toEqual([
      {
        type: "quote",
        children: [
          { type: "paragraph", children: [t("a")] },
          { type: "quote", children: [{ type: "paragraph", children: [t("b")] }] },
        ],
      },
    ]);
    let block: Block | undefined = parseMarkdown(`${"> ".repeat(21)}x`)[0];
    let depth = 0;
    while (block?.type === "quote") {
      depth++;
      block = block.children[0];
    }
    expect(depth).toBe(20);
    expect(block).toEqual({ type: "paragraph", children: [t("> x")] });
  });

  it("starts a new list when the marker kind changes", () => {
    expect(parseMarkdown("- a\n1. b").map((b) => (b.type === "list" ? b.ordered : null))).toEqual([false, true]);
    expect(parseMarkdown("- a\n* b").map((b) => b.type)).toEqual(["list", "list"]);
  });

  it("reads ordered lists from their first number", () => {
    expect(parseMarkdown("3. a\n4. b")).toEqual([
      {
        type: "list",
        ordered: true,
        start: 3,
        items: [
          { checked: null, children: [{ type: "paragraph", children: [t("a")] }] },
          { checked: null, children: [{ type: "paragraph", children: [t("b")] }] },
        ],
      },
    ]);
    expect(parseMarkdown("1) a")[0]).toMatchObject({ type: "list", ordered: true, start: 1 });
  });

  it("nests an item indented two or more columns", () => {
    const [list] = parseMarkdown("- a\n  - b\n    - c");
    expect(list).toEqual({
      type: "list",
      ordered: false,
      start: 1,
      items: [
        {
          checked: null,
          children: [
            { type: "paragraph", children: [t("a")] },
            {
              type: "list",
              ordered: false,
              start: 1,
              items: [
                {
                  checked: null,
                  children: [
                    { type: "paragraph", children: [t("b")] },
                    {
                      type: "list",
                      ordered: false,
                      start: 1,
                      items: [{ checked: null, children: [{ type: "paragraph", children: [t("c")] }] }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
  });

  it("nests lists at most six levels, after which markers are text", () => {
    const src = Array.from({ length: 8 }, (_, k) => `${" ".repeat(2 * k)}- l${k}`).join("\n");
    let depth = 0;
    let list: Block | undefined = parseMarkdown(src)[0];
    while (list?.type === "list") {
      depth++;
      list = list.items[0]?.children.find((b) => b.type === "list");
    }
    expect(depth).toBe(6);
  });

  it("keeps an unindented line that follows an item (lazy text) inside the item", () => {
    const blocks = parseMarkdown("- a\nb\n\nc");
    expect(blocks).toEqual([
      {
        type: "list",
        ordered: false,
        start: 1,
        items: [{ checked: null, children: [{ type: "paragraph", children: [t("a"), { type: "break" }, t("b")] }] }],
      },
      { type: "paragraph", children: [t("c")] },
    ]);
  });

  it("does not take a lazy line while a fence in the item is open", () => {
    expect(parseMarkdown("1. ```\n   x\ny")).toEqual([
      { type: "list", ordered: true, start: 1, items: [{ checked: null, children: [{ type: "code", language: null, text: "x" }] }] },
      { type: "paragraph", children: [t("y")] },
    ]);
  });

  it("reads task items with [ ], [x] and [X]", () => {
    const [list] = parseMarkdown("- [ ] open\n- [x] done\n- [X] also");
    expect(list?.type === "list" && list.items.map((i) => i.checked)).toEqual([false, true, true]);
    expect(list?.type === "list" && list.items[0]?.children).toEqual([{ type: "paragraph", children: [t("open")] }]);
  });

  it("reads a pipe table with alignment and pads short rows", () => {
    expect(parseMarkdown("| a | b |\n| :-- | --: |\n| 1 | 2 |\n| 3 |")).toEqual([
      {
        type: "table",
        align: ["left", "right"],
        head: [[t("a")], [t("b")]],
        rows: [
          [[t("1")], [t("2")]],
          [[t("3")], []],
        ],
      },
    ]);
  });

  it("treats \\| inside a table cell as a literal pipe", () => {
    const [table] = parseMarkdown("| a \\| b | c |\n| --- | --- |\n| x | y |");
    expect(table?.type === "table" && table.head[0]).toEqual([t("a | b")]);
  });

  it("ends a table at a blank line", () => {
    expect(parseMarkdown("| a |\n| - |\n| 1 |\n\nafter").map((b) => b.type)).toEqual(["table", "paragraph"]);
  });

  it("needs a delimiter row with the same number of cells to make a table", () => {
    const blocks = parseMarkdown("| a | b |\n| --- |");
    expect(blocks.map((b) => b.type)).toEqual(["paragraph"]);
  });

  it("reads thematic breaks made of three or more of -, * or _", () => {
    for (const src of ["---", "* * *", "___", "- - -"]) expect(parseMarkdown(src)).toEqual([{ type: "rule" }]);
    expect(parseMarkdown("--").map((b) => b.type)).toEqual(["paragraph"]);
  });

  it("keeps raw HTML as text", () => {
    expect(parseMarkdown("<b>x</b>")).toEqual([{ type: "paragraph", children: [t("<b>x</b>")] }]);
  });
});

describe("parseMarkdown: inline", () => {
  it("takes the contents of a code span literally", () => {
    expect(para("`a *b*`")).toEqual([{ type: "code", value: "a *b*" }]);
    expect(para("``a ` b``")).toEqual([{ type: "code", value: "a ` b" }]);
    expect(para("`a")).toEqual([t("`a")]);
  });

  it("treats a backslash before ASCII punctuation as an escape", () => {
    expect(para("\\*not em\\*")).toEqual([t("*not em*")]);
    expect(para("\\q")).toEqual([t("\\q")]);
  });

  it("reads strong, emphasis and strikethrough", () => {
    expect(para("**a** __b__ *c* _d_ ~~e~~")).toEqual([
      { type: "strong", children: [t("a")] },
      t(" "),
      { type: "strong", children: [t("b")] },
      t(" "),
      { type: "emphasis", children: [t("c")] },
      t(" "),
      { type: "emphasis", children: [t("d")] },
      t(" "),
      { type: "strike", children: [t("e")] },
    ]);
  });

  it("does not read underscores inside a word as emphasis", () => {
    expect(para("snake_case_name")).toEqual([t("snake_case_name")]);
  });

  it("leaves unmatched delimiters as text", () => {
    expect(para("**a")).toEqual([t("**a")]);
    expect(para("a * b")).toEqual([t("a * b")]);
  });

  it("stops emphasis at a nesting depth of 10", () => {
    const src = `${"~~a ".repeat(12)}x${" a~~".repeat(12)}`;
    expect(strikeDepth(para(src))).toBe(10);
    expect(flat(para(src))).toContain("~~");
  });

  it("makes a link only for http, https and mailto URLs", () => {
    expect(para("[a](https://x.y)")).toEqual([{ type: "link", href: "https://x.y", children: [t("a")] }]);
    expect(para("[a](<https://x.y/a b>)")).toEqual([{ type: "link", href: "https://x.y/a b", children: [t("a")] }]);
    expect(para('[a](https://x.y "title")')).toEqual([{ type: "link", href: "https://x.y", children: [t("a")] }]);
    expect(para("[a](javascript:alert(1))")).toEqual([t("a")]);
    expect(para("[a](data:text/html,x)")).toEqual([t("a")]);
    expect(para("[a](/relative)")).toEqual([t("a")]);
  });

  it("shows an image as a link to its alt text, and only with a safe URL", () => {
    expect(para("![alt text](https://tracker.example/p.png)")).toEqual([
      { type: "link", href: "https://tracker.example/p.png", children: [t("alt text")] },
    ]);
    expect(para("![](https://a.b/c.png)")).toEqual([{ type: "link", href: "https://a.b/c.png", children: [t("https://a.b/c.png")] }]);
    expect(para("![x](javascript:1)")).toEqual([t("x")]);
  });

  it("reads autolinks for http, https and mailto only", () => {
    expect(para("<https://example.com>")).toEqual([{ type: "link", href: "https://example.com", children: [t("https://example.com")] }]);
    expect(para("<javascript:alert(1)>")).toEqual([t("<javascript:alert(1)>")]);
  });

  it("links a bare https URL and leaves its trailing punctuation out", () => {
    expect(para("see https://example.com/a.")).toEqual([
      t("see "),
      { type: "link", href: "https://example.com/a", children: [t("https://example.com/a")] },
      t("."),
    ]);
  });

  it("keeps a balanced closing parenthesis in a bare URL", () => {
    expect(para("https://en.wikipedia.org/wiki/Foo_(bar).")).toEqual([
      { type: "link", href: "https://en.wikipedia.org/wiki/Foo_(bar)", children: [t("https://en.wikipedia.org/wiki/Foo_(bar)")] },
      t("."),
    ]);
  });

  it("does not put a link inside link text", () => {
    expect(para("[a https://x.y b](https://z)")).toEqual([{ type: "link", href: "https://z", children: [t("a https://x.y b")] }]);
  });

  it("leaves a bare javascript: word as text", () => {
    expect(para("javascript:alert(1)")).toEqual([t("javascript:alert(1)")]);
  });

  it("keeps @mentions and #123 references as text", () => {
    expect(para("@mention and #123")).toEqual([t("@mention and #123")]);
  });
});

describe("parseMarkdown: headings", () => {
  it("reads a heading line of 60000 spaces in under a second", () => {
    const line = `# a${" ".repeat(60000)}x`;
    const started = performance.now();
    const blocks = parseMarkdown(line);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ type: "heading", level: 3 });
  });

  it("removes a closing run of hashes only after a space or tab", () => {
    expect(parseMarkdown("# a #")).toEqual([{ type: "heading", level: 3, children: [t("a")] }]);
    expect(parseMarkdown("# a#")).toEqual([{ type: "heading", level: 3, children: [t("a#")] }]);
    expect(parseMarkdown("# #")).toEqual([{ type: "heading", level: 3, children: [] }]);
  });

  it("trims spaces after the text, and takes a tab after the hashes", () => {
    expect(parseMarkdown("# a   ")).toEqual([{ type: "heading", level: 3, children: [t("a")] }]);
    expect(parseMarkdown("#\ta")).toEqual([{ type: "heading", level: 3, children: [t("a")] }]);
  });

  it("takes at most six hashes, and up to three leading spaces", () => {
    expect(parseMarkdown("####### a").map((b) => b.type)).toEqual(["paragraph"]);
    expect(parseMarkdown("   # a")).toEqual([{ type: "heading", level: 3, children: [t("a")] }]);
  });
});

describe("parseMarkdown: indented code", () => {
  it("reads four spaces or a tab as code, with the text as written", () => {
    expect(parseMarkdown("    a\n    b")).toEqual([{ type: "code", language: null, text: "a\nb" }]);
    expect(parseMarkdown("\tc")).toEqual([{ type: "code", language: null, text: "c" }]);
  });

  it("keeps a blank line inside the block, and ends the block at a less indented line", () => {
    expect(parseMarkdown("    a\n\n    b\nc")).toEqual([
      { type: "code", language: null, text: "a\n\nb" },
      { type: "paragraph", children: [t("c")] },
    ]);
  });

  it("removes four columns of indentation from each line and keeps the rest", () => {
    expect(parseMarkdown("      a\n        b")).toEqual([{ type: "code", language: null, text: "  a\n    b" }]);
  });

  it("keeps four spaces on each line of a block indented eight spaces", () => {
    expect(parseMarkdown("        a\n        b")).toEqual([{ type: "code", language: null, text: "    a\n    b" }]);
  });

  it("removes four columns after the item's own width inside a list item", () => {
    expect(parseMarkdown("- x\n\n          a\n          b")).toEqual([
      {
        type: "list",
        ordered: false,
        start: 1,
        items: [
          {
            checked: null,
            children: [
              { type: "paragraph", children: [t("x")] },
              { type: "code", language: null, text: "    a\n    b" },
            ],
          },
        ],
      },
    ]);
  });

  it("does not take blank lines at its end", () => {
    expect(parseMarkdown("    a\n\n\nafter")).toEqual([
      { type: "code", language: null, text: "a" },
      { type: "paragraph", children: [t("after")] },
    ]);
  });

  it("continues a paragraph rather than starting code", () => {
    expect(parseMarkdown("a\n    b")).toEqual([{ type: "paragraph", children: [t("a"), { type: "break" }, t("b")] }]);
  });

  it("reads indented code inside a list item from four columns past its content column", () => {
    expect(parseMarkdown("- a\n\n      b")).toEqual([
      {
        type: "list",
        ordered: false,
        start: 1,
        items: [
          {
            checked: null,
            children: [
              { type: "paragraph", children: [t("a")] },
              { type: "code", language: null, text: "b" },
            ],
          },
        ],
      },
    ]);
  });

  it("keeps a line indented less than four columns past the content column as paragraph text", () => {
    expect(parseMarkdown("- a\n\n    b")).toEqual([
      {
        type: "list",
        ordered: false,
        start: 1,
        items: [
          {
            checked: null,
            children: [
              { type: "paragraph", children: [t("a")] },
              { type: "paragraph", children: [t("b")] },
            ],
          },
        ],
      },
    ]);
  });

  it("strips the content column from a fenced block in a numbered item", () => {
    expect(parseMarkdown("1. item\n\n   ```\n   code\n   ```")).toEqual([
      {
        type: "list",
        ordered: true,
        start: 1,
        items: [
          {
            checked: null,
            children: [
              { type: "paragraph", children: [t("item")] },
              { type: "code", language: null, text: "code" },
            ],
          },
        ],
      },
    ]);
  });

  it("uses the four-column content column of a two-digit number", () => {
    expect(parseMarkdown("10. item\n\n    ```\n    code\n    ```")).toEqual([
      {
        type: "list",
        ordered: true,
        start: 10,
        items: [
          {
            checked: null,
            children: [
              { type: "paragraph", children: [t("item")] },
              { type: "code", language: null, text: "code" },
            ],
          },
        ],
      },
    ]);
  });

  it("strips the opening fence's indentation from a fenced block in a bullet item", () => {
    expect(parseMarkdown("- Run this:\n\n    ```\n    npm install\n    ```")).toEqual([
      {
        type: "list",
        ordered: false,
        start: 1,
        items: [
          {
            checked: null,
            children: [
              { type: "paragraph", children: [t("Run this:")] },
              { type: "code", language: null, text: "npm install" },
            ],
          },
        ],
      },
    ]);
  });

  it("strips the opening fence's indentation from a fenced block in a numbered item", () => {
    expect(parseMarkdown("1. Run this:\n\n    ```\n    npm install\n    ```")).toEqual([
      {
        type: "list",
        ordered: true,
        start: 1,
        items: [
          {
            checked: null,
            children: [
              { type: "paragraph", children: [t("Run this:")] },
              { type: "code", language: null, text: "npm install" },
            ],
          },
        ],
      },
    ]);
  });

  it("continues a quoted paragraph with a lazy line, as CommonMark does", () => {
    expect(parseMarkdown("> a\nb")).toEqual([
      { type: "quote", children: [{ type: "paragraph", children: [t("a"), { type: "break" }, t("b")] }] },
    ]);
  });

  it("ends a quote's lazy continuation at a blank line, a new block, or an open fence", () => {
    expect(parseMarkdown("> a\n\nb").map((b) => b.type)).toEqual(["quote", "paragraph"]);
    expect(parseMarkdown("> a\n# b").map((b) => b.type)).toEqual(["quote", "heading"]);
    expect(parseMarkdown("> ```\nb").map((b) => b.type)).toEqual(["quote", "paragraph"]);
  });

  it("reads an indented list marker as code, not as a list", () => {
    expect(parseMarkdown("    - a")).toEqual([{ type: "code", language: null, text: "- a" }]);
    expect(parseMarkdown("    # a")).toEqual([{ type: "code", language: null, text: "# a" }]);
  });
});

describe("parseMarkdown: HTML comments and character references", () => {
  it("removes an HTML comment from text, including one that spans lines", () => {
    expect(para("a<!-- hidden -->b")).toEqual([t("ab")]);
    expect(para("a<!--\nx\n-->b")).toEqual([t("ab")]);
  });

  it("keeps an unclosed comment as text", () => {
    expect(para("a <!-- b")).toEqual([t("a <!-- b")]);
  });

  it("keeps comment text in code spans and code blocks", () => {
    expect(para("`<!-- x -->`")).toEqual([{ type: "code", value: "<!-- x -->" }]);
    expect(parseMarkdown("```\n<!-- x -->\n```")).toEqual([{ type: "code", language: null, text: "<!-- x -->" }]);
  });

  it("decodes named and numeric character references in text", () => {
    expect(para("&amp; &lt;b&gt; &quot;q&quot; &apos;&nbsp;&#65;&#x42;")).toEqual([t('& <b> "q" \' AB')]);
  });

  it("keeps an unknown name as written, and a reference in a code span as written", () => {
    expect(para("&foo; `&amp;`")).toEqual([t("&foo; "), { type: "code", value: "&amp;" }]);
  });

  it("uses U+FFFD for a numeric reference that is not a character", () => {
    expect(para("&#0;&#x110000;&#xD800;")).toEqual([t("���")]);
  });

  it("does not decode references in a link target or an autolink", () => {
    expect(para("[a](https://x.y/?b=1&amp;c=2) <https://x.y/?d=1&amp;e=2>")).toEqual([
      { type: "link", href: "https://x.y/?b=1&amp;c=2", children: [t("a")] },
      t(" "),
      { type: "link", href: "https://x.y/?d=1&amp;e=2", children: [t("https://x.y/?d=1&amp;e=2")] },
    ]);
  });

  it("decodes references in a heading", () => {
    expect(parseMarkdown("# a &amp; b")).toEqual([{ type: "heading", level: 3, children: [t("a & b")] }]);
  });
});

describe("parseMarkdown: setext headings, block comments and more references", () => {
  it("reads a paragraph over === as a level 3 heading and over --- as level 4", () => {
    expect(parseMarkdown("Title\n===")).toEqual([{ type: "heading", level: 3, children: [t("Title")] }]);
    expect(parseMarkdown("Title\n---")).toEqual([{ type: "heading", level: 4, children: [t("Title")] }]);
  });

  it("makes a multi-line paragraph over an underline one heading", () => {
    expect(parseMarkdown("Foo\nbar\n===")).toEqual([{ type: "heading", level: 3, children: [t("Foo"), { type: "break" }, t("bar")] }]);
  });

  it("does not let an underline continue a quote or a list item lazily", () => {
    expect(parseMarkdown("> a\n===").map((b) => b.type)).toEqual(["quote", "paragraph"]);
    expect(parseMarkdown("- a\n===").map((b) => b.type)).toEqual(["list", "paragraph"]);
  });

  it("keeps a spaced rule as a thematic break after a paragraph", () => {
    expect(parseMarkdown("Title\n- - -").map((b) => b.type)).toEqual(["paragraph", "rule"]);
  });

  it("removes a block HTML comment that spans a blank line", () => {
    expect(parseMarkdown("<!--\n\nhidden\n-->")).toEqual([]);
    expect(parseMarkdown("a\n\n<!--\n\nx\n-->\n\nb")).toEqual([
      { type: "paragraph", children: [t("a")] },
      { type: "paragraph", children: [t("b")] },
    ]);
  });

  it("keeps the text after the closing --> of a block comment as a block of its own", () => {
    expect(parseMarkdown("<!-- a\n-->b\nc")).toEqual([
      { type: "paragraph", children: [t("b")] },
      { type: "paragraph", children: [t("c")] },
    ]);
  });

  it("leaves a comment closed on its opening line as it was", () => {
    expect(parseMarkdown("<!-- a -->b")).toEqual([{ type: "paragraph", children: [t("b")] }]);
  });

  it("keeps a block comment with no end as text", () => {
    expect(parseMarkdown("<!--\n\nx")).toEqual([
      { type: "paragraph", children: [t("<!--")] },
      { type: "paragraph", children: [t("x")] },
    ]);
  });

  it("decodes the common HTML names", () => {
    expect(para("&copy;")).toEqual([t("©")]);
    expect(para("&copy; &reg; &trade; &hellip; &mdash; &ndash; &lsquo;x&rsquo; &ldquo;y&rdquo;")).toEqual([t("© ® ™ … — – ‘x’ “y”")]);
    expect(para("&times;&divide;&euro;&pound;&yen;&cent;&sect;&para;&deg;&plusmn;&middot;&bull;&larr;&rarr;&uarr;&darr;&laquo;&raquo;")).toEqual([
      t("×÷€£¥¢§¶°±·•←→↑↓«»"),
    ]);
  });
});

describe("parseMarkdown: long input", () => {
  it("trims the trailing parentheses of a 60000-character bare URL in under a second", () => {
    const host = "https://x.y/";
    const url = `${host}${"a".repeat(60000 - host.length - 30000)}`;
    const src = `${url}${")".repeat(30000)}`;
    expect(src.length).toBe(60000);
    const started = performance.now();
    const inline = para(src);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(inline).toEqual([
      { type: "link", href: url, children: [t(url)] },
      t(")".repeat(30000)),
    ]);
  });

  it("parses 300 unmatched backtick runs of distinct lengths, then 50000 more runs, in under a second", () => {
    const unmatched = Array.from({ length: 300 }, (_, k) => `${"`".repeat(2 * k + 2)}x`).join(" ");
    const src = `${unmatched} ${"` ".repeat(50000)}`;
    expect(src.length).toBeLessThan(200000);
    const started = performance.now();
    const inline = para(src);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(flat(inline).startsWith("``x ````x ")).toBe(true);
  });

  it("reads 65000 characters of \"[](\" in under a second, with no links", () => {
    const src = "[](".repeat(21667).slice(0, 65000);
    const started = performance.now();
    const inline = para(src);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(inline).toEqual([t(src)]);
  });

  it("makes no link from a destination once the parse's budget for destinations is spent", () => {
    const src = `${"[](".repeat(21667)}[a](mailto:a@b.c)`;
    expect(para(src).some((node) => node.type === "link")).toBe(false);
  });
});

describe("safeHref", () => {
  it("accepts http, https and mailto after trimming and lower-casing the scheme", () => {
    expect(safeHref("  HTTPS://x.y ")).toBe("HTTPS://x.y");
    expect(safeHref("mailto:a@b.c")).toBe("mailto:a@b.c");
  });

  it("rejects other schemes and relative URLs", () => {
    expect(safeHref("javascript:1")).toBeNull();
    expect(safeHref("data:text/html,x")).toBeNull();
    expect(safeHref("//x.y")).toBeNull();
    expect(safeHref("/relative")).toBeNull();
  });
});
