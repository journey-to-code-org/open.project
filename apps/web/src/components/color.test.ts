import { describe, expect, it } from "vitest";
import {
  GITHUB_DEFAULT_LABEL_COLORS,
  THEME_PAIRS,
  contrastRatio,
  hexToRgb,
  normaliseHex,
  readableTextOn,
} from "./color";

const AA_NORMAL_TEXT = 4.5;

describe("readableTextOn", () => {
  it.each(GITHUB_DEFAULT_LABEL_COLORS.map((hex) => [hex]))("gives at least 4.5:1 on the GitHub label colour %s", (hex) => {
    const text = readableTextOn(hex);
    expect(contrastRatio(hex, text)).toBeGreaterThanOrEqual(AA_NORMAL_TEXT);
  });

  it("gives at least 4.5:1 on every six-digit colour in a 16-step sweep of RGB", () => {
    const steps = [];
    for (let r = 0; r <= 255; r += 17) for (let g = 0; g <= 255; g += 17) for (let b = 0; b <= 255; b += 17) steps.push(rgbHex(r, g, b));
    expect(steps).toHaveLength(16 ** 3);
    const worst = Math.min(...steps.map((hex) => contrastRatio(hex, readableTextOn(hex))));
    expect(worst).toBeGreaterThanOrEqual(AA_NORMAL_TEXT);
  });

  it("picks white on black and black on white", () => {
    expect(readableTextOn("#000000")).toBe("#ffffff");
    expect(readableTextOn("ffffff")).toBe("#000000");
  });

  it("picks black on a pale label and white on a dark label", () => {
    expect(readableTextOn("e4e669")).toBe("#000000");
    expect(readableTextOn("1f2328")).toBe("#ffffff");
  });

  it("returns the higher-contrast option for the GitHub bug label", () => {
    const chosen = readableTextOn("d73a4a");
    const other = chosen === "#000000" ? "#ffffff" : "#000000";
    expect(contrastRatio("d73a4a", chosen)).toBeGreaterThan(contrastRatio("d73a4a", other));
  });
});

describe("theme pairs", () => {
  it.each(
    (["light", "dark"] as const).flatMap((theme) => {
      const p = THEME_PAIRS[theme];
      return [
        [theme, "text on page", p.text, p.page],
        [theme, "text on panel", p.text, p.panel],
        [theme, "muted on page", p.muted, p.page],
        [theme, "muted on panel", p.muted, p.panel],
        [theme, "error on page", p.error, p.page],
        [theme, "error on panel", p.error, p.panel],
        [theme, "warn on panel", p.warn, p.panel],
        [theme, "warn on warn background", p.warn, p.warnBg],
      ];
    }),
  )("%s theme: %s reaches 4.5:1", (_theme, _label, fg, bg) => {
    expect(contrastRatio(fg, bg)).toBeGreaterThanOrEqual(AA_NORMAL_TEXT);
  });
});

describe("contrastRatio and parsing", () => {
  it("returns 21 for black on white and 1 for a colour on itself", () => {
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrastRatio("#336699", "#336699")).toBeCloseTo(1, 5);
  });

  it("parses with or without the leading #", () => {
    expect(hexToRgb("#ff8000")).toEqual([255, 128, 0]);
    expect(hexToRgb("ff8000")).toEqual([255, 128, 0]);
  });

  it("rejects three-digit and non-hex input", () => {
    expect(() => hexToRgb("#fff")).toThrow();
    expect(() => hexToRgb("zzzzzz")).toThrow();
  });

  it("normalises a label colour to lowercase #rrggbb or returns null", () => {
    expect(normaliseHex("D73A4A")).toBe("#d73a4a");
    expect(normaliseHex("#00ff00")).toBe("#00ff00");
    expect(normaliseHex("0ff")).toBeNull();
    expect(normaliseHex("#zz0000")).toBeNull();
  });
});

function rgbHex(r: number, g: number, b: number): string {
  return [r, g, b].map((channel) => channel.toString(16).padStart(2, "0")).join("");
}
