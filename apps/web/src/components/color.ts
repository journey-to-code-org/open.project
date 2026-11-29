// WCAG 2.x colour helpers (WP-WEB-SHELL). Pure functions, no DOM.
// The theme values here must match the custom properties in apps/web/src/styles.css.

/**
 * The GitHub default label colours (without "#"), which every new repository starts with.
 * VERIFY: these are the default set as recalled; check them against a live repository's labels before
 * relying on the list as exhaustive. The contrast test also sweeps every six-digit colour, so the list
 * is not what guarantees the property.
 */
export const GITHUB_DEFAULT_LABEL_COLORS = [
  "d73a4a", // bug
  "0075ca", // documentation
  "cfd3d7", // duplicate
  "a2eeef", // enhancement
  "7057ff", // good first issue
  "008672", // help wanted
  "e4e669", // invalid
  "d876e3", // question
  "ffffff", // wontfix
] as const;

/** Text and background pairs that the stylesheet uses. The test checks each pair reaches 4.5:1. */
export const THEME_PAIRS = {
  light: {
    text: "#1c2128",
    panel: "#ffffff",
    page: "#f6f7f9",
    muted: "#596273",
    error: "#b42318",
    warn: "#8a5a00",
    warnBg: "#fff6e0",
  },
  dark: {
    text: "#e6e9ed",
    panel: "#1a1f25",
    page: "#111418",
    muted: "#a7b0be",
    error: "#ff8a80",
    warn: "#f5c46b",
    warnBg: "#2c2412",
  },
} as const;

const HEX6 = /^#?([0-9a-fA-F]{6})$/;

/** Parses "#rrggbb" or "rrggbb" into 0 to 255 channels. Throws for anything else. */
export function hexToRgb(hex: string): [number, number, number] {
  const match = HEX6.exec(hex.trim());
  if (!match) throw new Error(`not a six digit hex colour: ${hex}`);
  const value = match[1]!;
  return [0, 2, 4].map((i) => parseInt(value.slice(i, i + 2), 16)) as [number, number, number];
}

/** WCAG relative luminance of a colour. */
export function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((channel) => {
    const c = channel / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio between two colours, from 1 to 21. */
export function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const [hi, lo] = la > lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * Picks black or white text for a background, whichever contrasts more. For any background the better
 * of the two is at least 4.58:1, so the result always meets WCAG AA for normal text (4.5:1).
 */
export function readableTextOn(hex: string): "#000000" | "#ffffff" {
  return contrastRatio(hex, "#000000") >= contrastRatio(hex, "#ffffff") ? "#000000" : "#ffffff";
}

/** Normalises a GitHub label colour to "#rrggbb". Returns null for anything that is not six hex digits. */
export function normaliseHex(value: string): string | null {
  const match = HEX6.exec(value.trim());
  return match ? `#${match[1]!.toLowerCase()}` : null;
}
