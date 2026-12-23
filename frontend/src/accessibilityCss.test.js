// CAR-72: CSS-level accessibility rules that jsdom cannot compute, checked on the stylesheet's text (read with fs from the
// frontend folder, because Vitest turns a stylesheet imported with ?raw into an empty string):
//  - the cold-start spinner and the Advisor typing dots stop under prefers-reduced-motion but stay visible as static dots;
//  - the Fuel Log scroll region shows a brand-coloured focus ring;
//  - the Car Profile row places its icon beside the label (the markup is checked in CarProfilePage.test.jsx).

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync("src/index.css", "utf8");

/** The declarations of the first rule for `selector` (exact selector text), outside any @media block. */
function rule(selector, source = css) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|\\n)${escaped} \\{([^}]*)\\}`).exec(source)?.[1] ?? "";
}

const reducedMotion = (css.match(/@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\n\}/g) ?? []).join("\n");

describe("prefers-reduced-motion (CAR-72)", () => {
  it("both animations exist for everyone else (so these tests mean something)", () => {
    expect(rule(".cold-start-banner__spinner")).toMatch(/animation: cold-start-spin/);
    expect(rule(".advisor-typing span")).toMatch(/animation: advisor-typing-bounce/);
  });

  it("the cold-start spinner stops and becomes three static dots, not nothing", () => {
    const block = /\.cold-start-banner__spinner \{([^}]*)\}/.exec(reducedMotion)?.[1] ?? "";
    expect(block).toMatch(/animation: none/);
    expect(block).toMatch(/border: 0/);
    expect(block).toMatch(/radial-gradient\(circle, var\(--color-on-accent\)/);
    expect(block).toMatch(/width: 18px/);
    expect(block).toMatch(/height: 4px/);
  });

  it("the Advisor typing dots stop and stay as three static dots of rising opacity", () => {
    expect(/\.advisor-typing span \{([^}]*)\}/.exec(reducedMotion)?.[1]).toMatch(/animation: none/);
    const opacity = (n) => /opacity: ([\d.]+)/.exec(new RegExp(`\\.advisor-typing span:nth-child\\(${n}\\) \\{([^}]*)\\}`).exec(reducedMotion)?.[1] ?? "")?.[1];
    expect([opacity(1), opacity(2), opacity(3)]).toEqual(["0.5", "0.75", "1"]);
  });
});

describe("keyboard focus ring on the Fuel Log scroll region (CAR-72)", () => {
  it("is drawn in the theme's primary colour and is thick enough to see", () => {
    const ring = rule(".fuel-log-table-wrap:focus-visible");
    expect(ring).toMatch(/outline: 3px solid var\(--color-primary\)/);
    expect(ring).toMatch(/outline-offset: 2px/);
  });
});

describe("Car Profile spec rows (CAR-72)", () => {
  it("place the icon (inside the term) in the empty first column, level with the label (CAR-76)", () => {
    const icon = rule(".car-profile__field-icon");
    expect(icon).toMatch(/position: absolute/);
    expect(icon).toMatch(/top: 0/);
    expect(icon).toMatch(/inset-inline-end: calc\(100% \+ var\(--spacing-unit\) \* 2\)/);
    expect(rule(".car-profile__field dt")).toMatch(/position: relative/);
    expect(rule(".car-profile__field")).toMatch(/display: grid/);
    expect(css).not.toContain("content: attr(data-icon)");
  });
});

describe("table scroll wrappers (QA fix)", () => {
  // .sr-only is position: absolute. Without a positioned ancestor inside the scrolling wrapper, the Expenses table's
  // "Actions" header span was placed against the page and widened it by 455 px at 390 px (overflow clipping only
  // applies to descendants whose containing block is the scroller). jsdom has no layout, so the rule is checked.
  it("the wrapper is positioned, so its screen-reader-only text is clipped with the table instead of widening the page", () => {
    expect(rule(".sr-only")).toMatch(/position: absolute/);
    expect(rule(".fuel-log-table-wrap")).toMatch(/position: relative/);
    expect(rule(".fuel-log-table-wrap")).toMatch(/overflow-x: auto/);
  });
});

describe("focus ring on the photo and scan pickers (PLAN-20)", () => {
  // The file inputs are .sr-only, so a keyboard user's focus has to show on the label. jsdom cannot compute :has() or
  // :focus-visible, so the stylesheet text is checked. Real Tab walks in the harness cover the rendering.
  // \s* between the two selectors: the file may use CRLF line endings.
  const ring =
    /label:has\(\+ input\[type="file"\]:focus-visible\),\s*\.car-photo:has\(> input\[type="file"\]:focus-visible\) label \{([^}]*)\}/.exec(css)?.[1] ?? "";

  it("covers a label placed before its input and Car Onboarding's labels after it", () => {
    expect(ring).not.toBe("");
  });

  it("draws the standard ring, with a surface gap so it reads on a photo", () => {
    expect(ring).toMatch(/outline: 2px solid var\(--color-primary\)/);
    expect(ring).toMatch(/outline-offset: 2px/);
    expect(ring).toMatch(/box-shadow: 0 0 0 2px var\(--color-surface\)/);
  });

  it("is keyboard-only: no plain :focus rule, so a mouse click draws nothing", () => {
    expect(css).not.toMatch(/input\[type="file"\]:focus[^-]/);
  });

  it("still hides the file input itself with .sr-only, so the label is the only thing to ring", () => {
    expect(rule(".sr-only")).toMatch(/clip-path: inset\(50%\)/);
  });
});
