// CAR-77, Blueprint remodel: the active-link bar in the header must be seen. The header is now the fixed Blueprint
// surface (--bp-surface), not the brand's primary, so the bar is the Blueprint gold (--bp-action) and one pair is
// checked against the WCAG non-text minimum of 3:1. The car accent on the old per-brand header failed (Audi 1.35:1,
// Honda 1.99:1, Toyota 2.07:1, BMW 2.58:1), so this also fails if the bar goes back to the car accent. Read from disk.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_THEME, getBrandTheme, RECOGNIZED_MAKES } from "./carBrandThemes.js";

const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const channel = (v) => {
  const c = v / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};
const luminance = (hex) => {
  const [r, g, b] = rgb(hex).map(channel);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => (Math.max(luminance(a), luminance(b)) + 0.05) / (Math.min(luminance(a), luminance(b)) + 0.05);

const css = readFileSync("src/index.css", "utf8");
const themes = [["default", DEFAULT_THEME], ...RECOGNIZED_MAKES.map((make) => [make, getBrandTheme(make)])];
const token = (name) => new RegExp(`--${name}: (#[0-9a-f]{6});`).exec(css)?.[1];
const BAR = token("bp-action");
const SURFACE = token("bp-surface");

describe("the active-link bar on the header (CAR-77)", () => {
  it("covers the default theme and all eight brands", () => {
    expect(themes).toHaveLength(9);
  });

  it("the header is the fixed Blueprint surface, whatever the car", () => {
    expect(/\n\.site-nav \{([^}]*)\}/.exec(css)?.[1]).toContain("background-color: var(--bp-surface)");
  });

  it("the gold bar is at least 3:1 on that surface", () => {
    expect(contrast(BAR, SURFACE)).toBeGreaterThanOrEqual(3);
  });

  it("the stylesheet draws the bar in the Blueprint gold, not in the car accent (which fails 3:1 on four brands)", () => {
    const bar = /\.site-nav__links > li > a\.active::after,\s*\n\.site-nav__menu-btn\.active::after \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(bar).toContain("background-color: var(--bp-action)");
    expect(bar).not.toMatch(/--color-accent/);
  });

  it("and the accent really would fail, so the choice is not arbitrary", () => {
    const failing = themes.filter(([, theme]) => contrast(theme["--color-accent"], theme["--color-primary"]) < 3);
    expect(failing.length).toBeGreaterThanOrEqual(4);
  });
});
