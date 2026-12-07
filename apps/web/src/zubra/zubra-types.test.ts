import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { reactTypings } from "../../scripts/zubra-types";

describe("Zubra component typings", () => {
  it.each(reactTypings())("$file is what the compiler writes for React", ({ file, dts }) => {
    expect(readFileSync(file, "utf8"), "Run: npm run zubra:types -w @open-project/web").toBe(dts);
  });
});
