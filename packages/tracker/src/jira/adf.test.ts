import { describe, expect, it } from "vitest";
import { adfToText, textToAdf } from "./adf";

const text = (value: string) => ({ type: "text", text: value });
const paragraph = (...content: unknown[]) => ({ type: "paragraph", content });
const doc = (...content: unknown[]) => ({ type: "doc", version: 1, content });

describe("adfToText", () => {
  it("turns a hard break inside a paragraph into a newline", () => {
    const input = doc(paragraph(text("Line one"), { type: "hardBreak" }, text("Line two")));
    expect(adfToText(input)).toBe("Line one\nLine two");
  });

  it("keeps the items of a nested bullet list on their own lines, in order", () => {
    const input = doc({
      type: "bulletList",
      content: [
        {
          type: "listItem",
          content: [
            paragraph(text("Parent")),
            {
              type: "bulletList",
              content: [{ type: "listItem", content: [paragraph(text("Child"))] }],
            },
          ],
        },
        { type: "listItem", content: [paragraph(text("Sibling"))] },
      ],
    });
    expect(adfToText(input)).toBe("Parent\n\nChild\n\nSibling");
  });

  it("uses a mention's text, or @ and its id when it has no text", () => {
    const named = doc(
      paragraph(text("Hi "), { type: "mention", attrs: { id: "acc-9", text: "@Ada" } }, text("!")),
    );
    const unnamed = doc(paragraph(text("Hi "), { type: "mention", attrs: { id: "acc-9" } }));
    expect(adfToText(named)).toBe("Hi @Ada!");
    expect(adfToText(unnamed)).toBe("Hi @acc-9");
  });

  it("gives an empty document and a document without content an empty string", () => {
    expect(adfToText({ type: "doc", version: 1, content: [] })).toBe("");
    expect(adfToText({ type: "doc", version: 1 })).toBe("");
  });

  it("gives a string, null and undefined an empty string", () => {
    expect(adfToText("plain text")).toBe("");
    expect(adfToText(null)).toBe("");
    expect(adfToText(undefined)).toBe("");
  });

  it("writes an inline card as its url", () => {
    const input = doc(paragraph({ type: "inlineCard", attrs: { url: "https://example.com/a" } }));
    expect(adfToText(input)).toBe("https://example.com/a");
  });

  it("reads the children of an unknown node", () => {
    const input = doc({ type: "panel", content: [paragraph(text("Inside a panel"))] });
    expect(adfToText(input)).toBe("Inside a panel");
  });

  it("stops descending past the depth cap and keeps the text before it", () => {
    let deep: unknown = text("too deep");
    for (let level = 0; level < 200; level++) deep = { type: "panel", content: [deep] };
    expect(adfToText(doc(paragraph(text("Shallow")), deep))).toBe("Shallow");
  });

  it("keeps text that sits within the depth cap", () => {
    let nested: unknown = text("near the top");
    for (let level = 0; level < 10; level++) nested = { type: "panel", content: [nested] };
    expect(adfToText(doc(nested))).toBe("near the top");
  });
});

describe("textToAdf", () => {
  it("round-trips two paragraphs", () => {
    const original = "First paragraph.\n\nSecond paragraph.";
    expect(adfToText(textToAdf(original))).toBe(original);
  });

  it("turns a single newline inside a paragraph into a hard break", () => {
    expect(textToAdf("a\nb").content).toEqual([
      { type: "paragraph", content: [{ type: "text", text: "a" }, { type: "hardBreak" }, { type: "text", text: "b" }] },
    ]);
  });

  it("gives empty text one empty paragraph with no content key", () => {
    const document = textToAdf("");
    expect(document).toEqual({ type: "doc", version: 1, content: [{ type: "paragraph" }] });
    expect(Object.keys(document.content[0] ?? {})).toEqual(["type"]);
  });
});
