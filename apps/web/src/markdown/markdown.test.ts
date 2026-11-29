import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown } from "./Markdown";

/** Server markup for the component (no DOM is needed to check what it emits). */
function html(text: string, empty?: string): string {
  return renderToStaticMarkup(createElement(Markdown, empty === undefined ? { text } : { text, empty }));
}

const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

describe("Markdown", () => {
  it("shows the empty message for blank text", () => {
    expect(html("  \n ")).toBe('<p class="muted">No description.</p>');
    expect(html("", "Nothing yet.")).toBe('<p class="muted">Nothing yet.</p>');
  });

  it("escapes raw HTML and renders no script element", () => {
    const out = html("<script>alert(1)</script>");
    expect(out).not.toContain("<script");
    expect(out).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("drops a javascript: link to its text", () => {
    const out = html("[click](javascript:alert(1))");
    expect(out).not.toContain("href");
    expect(out).toContain(">click<");
  });

  it("drops a data: link to its text", () => {
    const out = html("[x](data:text/html,<b>hi</b>)");
    expect(out).not.toContain("href");
    expect(out).toContain(">x<");
  });

  it("keeps a safe link with escaped attributes, opened with noopener noreferrer", () => {
    expect(html('[ok](https://example.com/a?b=1&c="2")')).toContain(
      '<a href="https://example.com/a?b=1&amp;c=&quot;2&quot;" target="_blank" rel="noopener noreferrer">ok</a>',
    );
  });

  it("shows an image as a link to its alt text, with no image loaded", () => {
    const out = html("![alt text](https://tracker.example/p.png)");
    expect(out).toContain('<a href="https://tracker.example/p.png" target="_blank" rel="noopener noreferrer">alt text</a>');
    expect(out).not.toContain("<img");
  });

  it("renders bold, italic, strikethrough and inline code", () => {
    const out = html("**bold** *italic* ~~gone~~ `code`");
    expect(out).toContain("<strong>bold</strong>");
    expect(out).toContain("<em>italic</em>");
    expect(out).toContain("<del>gone</del>");
    expect(out).toContain("<code>code</code>");
  });

  it("renders fenced code with a language class", () => {
    expect(html("```ts\nconst a = 1;\n```")).toContain('<pre><code class="language-ts">const a = 1;</code></pre>');
  });

  it("renders ordered and unordered lists", () => {
    expect(html("1. one\n2. two")).toContain("<ol><li><p>one</p></li><li><p>two</p></li></ol>");
    expect(html("- a\n- b")).toContain("<ul><li><p>a</p></li><li><p>b</p></li></ul>");
    expect(html("3. a")).toContain('<ol start="3">');
  });

  it("renders a nested list inside its item", () => {
    const out = html("- a\n  - b");
    expect(count(out, "<ul>")).toBe(2);
    expect(out).toContain("<li><p>a</p><ul><li><p>b</p></li></ul></li>");
  });

  it("renders task items as a disabled checkbox inside a label with the task text", () => {
    const out = html("- [ ] open\n- [x] done");
    expect(count(out, 'type="checkbox"')).toBe(2);
    expect(count(out, "disabled")).toBe(2);
    expect(out).toContain('<label><input type="checkbox" disabled=""/> open</label>');
    expect(out).toContain('<label><input type="checkbox" disabled="" checked=""/> done</label>');
    expect(out).not.toContain("aria-label");
  });

  it("names a task with no text by its state, with the words kept off screen", () => {
    const out = html("- [x]");
    expect(out).toContain('<label><input type="checkbox" disabled="" checked=""/><span class="sr-only">Done</span></label>');
    expect(out).not.toContain("aria-label");
  });

  it("renders an indented code block", () => {
    expect(html("    x = 1\n    y = 2")).toContain("<pre><code>x = 1\ny = 2</code></pre>");
  });

  it("renders a fenced block in a list item without the fence's indentation", () => {
    expect(html("- Run this:\n\n    ```\n    npm install\n    ```")).toContain("<pre><code>npm install</code></pre>");
  });

  it("removes an HTML comment and decodes character references in text", () => {
    expect(html("a<!-- hidden -->b &amp; &lt;i&gt;")).toContain("<p>ab &amp; &lt;i&gt;</p>");
  });

  it("keeps a character reference in a link target as written", () => {
    expect(html("[x](https://e.example/?a=1&amp;b=2)")).toContain('href="https://e.example/?a=1&amp;amp;b=2"');
  });

  it("renders a table with column alignment and a column-scoped header", () => {
    const out = html("| a | b |\n| :-: | --: |\n| 1 | 2 |");
    expect(out).toContain('<th scope="col" style="text-align:center">a</th>');
    expect(out).toContain('<td style="text-align:right">2</td>');
    expect(out).toContain('<div class="md-table">');
  });

  it("renders a quote and a rule", () => {
    const out = html("> hi\n\n---");
    expect(out).toContain("<blockquote><p>hi</p></blockquote>");
    expect(out).toContain("<hr");
  });

  it("renders # as an h3, never an h1", () => {
    const out = html("# Title");
    expect(out).toContain("<h3>Title</h3>");
    expect(out).not.toContain("<h1");
  });

  it("links a bare https URL, and leaves a bare javascript: word as text", () => {
    const out = html("see https://example.com and javascript:alert(1)");
    expect(out).toContain('<a href="https://example.com" target="_blank" rel="noopener noreferrer">https://example.com</a>');
    expect(out).not.toContain('<a href="javascript');
    expect(out).toContain("javascript:alert(1)");
  });

  it("renders a line of 1000 '>' characters without throwing", () => {
    expect(html(`${">".repeat(1000)} x`)).toContain("&gt;");
  });

  it("renders a list nested 50 deep without throwing", () => {
    const src = Array.from({ length: 50 }, (_, k) => `${" ".repeat(2 * k)}- item${k}`).join("\n");
    expect(html(src)).toContain("item49");
  });
});
