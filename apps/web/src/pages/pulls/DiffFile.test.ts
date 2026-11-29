import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ErrorNote } from "./DiffFile";

describe("ErrorNote", () => {
  it("is an alert, so an inline comment or reply error is announced when it appears", () => {
    expect(renderToStaticMarkup(createElement(ErrorNote, { message: "Write the comment." }))).toBe(
      '<p class="error" role="alert">Write the comment.</p>',
    );
  });
});
