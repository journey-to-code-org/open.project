import { describe, expect, it } from "vitest";
import * as layout from "./Layout";

describe("Layout module", () => {
  it("exports only the layout, so the route context stays private to it", () => {
    expect(Object.keys(layout)).toEqual(["Layout"]);
  });
});
