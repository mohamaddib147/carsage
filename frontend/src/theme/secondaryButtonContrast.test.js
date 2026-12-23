// PLAN-21: the secondary and outline buttons (.btn-secondary, .btn-secondary--sm, .dashboard-action--outline) must be readable and
// visibly buttons on every car theme: text at least 4.5:1 on its fill, and the button's edge at least 3:1 against what it sits on, at
// rest, on hover and on keyboard focus. Each button is mounted inside the panels it really sits in, and its colours are worked out from
// index.css by the normal cascade, so a later rule that hides the edge fails here. Disabled buttons are exempt from contrast in WCAG and
// are not checked. Read from disk, like themeContrast.test.js.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_THEME, getBrandTheme, RECOGNIZED_MAKES } from "./carBrandThemes.js";

const channel = (v) => {
  const c = v / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};
const luminance = ([r, g, b]) => 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
/** Contrast ratio between two [r, g, b] colours (1 to 21). */
const contrast = (a, b) => {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};

// Hover and focus become classes, which have the same specificity, so jsdom can match them.
const css = readFileSync("src/index.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replaceAll(":hover", ".is-hover").replaceAll(":focus-visible", ".is-focus");
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].flatMap(([, selectors, body]) => {
  const decls = Object.fromEntries([...body.matchAll(/([\w-]+)\s*:\s*([^;]+)/g)].map(([, name, value]) => [name, value.trim()]));
  return selectors.split(",").map((selector) => ({ selector: selector.trim(), decls }));
});

/** Whether `el` matches `selector`; false for what jsdom cannot parse (keyframe steps, fragments of split selectors). */
function matches(el, selector) {
  try {
    return el.matches(selector);
  } catch {
    return false;
  }
}

/** The declared value of `prop` that wins the cascade on `el`: highest specificity (classes only here), then the last rule. */
function declared(el, prop) {
  return rules
    .filter((r) => prop in r.decls && matches(el, r.selector))
    .sort((a, b) => a.selector.split(/[.[:]/).length - b.selector.split(/[.[:]/).length)
    .at(-1)?.decls[prop];
}

const tokens = Object.assign({}, ...rules.filter((r) => [":root", ".carsage-blueprint"].includes(r.selector)).map((r) => r.decls));

/** The opaque [r, g, b] of a CSS colour over `under`: hex, transparent, a token, or a token mixed with transparent. */
function paint(value, theme, under) {
  const mix = /^color-mix\(in srgb, (.+) ([\d.]+)%, transparent\)$/.exec(value);
  if (mix) return paint(mix[1], theme, under).map((c, i) => c * (mix[2] / 100) + under[i] * (1 - mix[2] / 100));
  const token = /^var\((--[\w-]+)\)$/.exec(value)?.[1];
  if (token) return paint(theme[token] ?? tokens[token], theme, under);
  if (value === "transparent") return under;
  if (!/^#[0-9a-f]{6}$/.test(value)) throw new Error(`cannot read the colour "${value}"`);
  return [1, 3, 5].map((i) => parseInt(value.slice(i, i + 2), 16));
}

/** Mounts nested elements with these classes and returns the innermost one. */
function mount(...classes) {
  document.body.innerHTML = "";
  return classes.reduce((parent, className) => {
    const el = document.createElement("div");
    el.className = className;
    parent.append(el);
    return el;
  }, document.body);
}

/** Text and edge contrast of a button; with no border and no inset ring, its edge is its fill. */
function measure(classes, theme) {
  const el = mount("carsage-blueprint", ...classes);
  const chain = [];
  for (let node = el.parentElement; node !== document.body; node = node.parentElement) chain.unshift(node);
  const under = chain.reduce((below, node) => paint(declared(node, "background-color") ?? "transparent", theme, below), [255, 255, 255]);
  const fill = paint(declared(el, "background-color"), theme, under);
  const text = declared(el, "color");
  const border = /^\d+px solid ?(.*)$/.exec(declared(el, "border") ?? "");
  const ring = /^inset 0 0 0 1px (.+)$/.exec(declared(el, "box-shadow") ?? "");
  const edge = border ? paint(border[1] || text, theme, under) : ring ? paint(ring[1], theme, under) : fill;
  return { text: contrast(paint(text, theme, fill), fill), edge: contrast(edge, under) };
}

const themes = [["default", DEFAULT_THEME], ...RECOGNIZED_MAKES.map((make) => [make, getBrandTheme(make)])];
const BUTTONS = [
  ["a secondary button on a white panel (Cancel, New Conversation, Scan a photo)", ["bp-panel", "btn-secondary"]],
  ["a secondary button on the account card (Request a new link)", ["bp-hero", "auth-card", "btn-secondary"]],
  ["a secondary button straight on the page", ["btn-secondary"]],
  ["the small Try again on the tinted fuel error", ["dashboard-hero", "dashboard-tiles__fuel-error", "btn-secondary btn-secondary--sm"]],
  ["the small Set up reminders on a tinted tile", ["dashboard-hero", "dashboard-tile", "btn-secondary btn-secondary--sm dashboard-tile__button"]],
  ["an outline quick action on the car card", ["bp-panel", "dashboard-hero", "dashboard-action dashboard-action--outline"]],
];
const STATES = [["at rest", ""], ["on hover", " is-hover"], ["on focus", " is-focus"]];
const cases = BUTTONS.flatMap(([name, classes]) => STATES.map(([state, suffix]) => [name, state, [...classes.slice(0, -1), classes.at(-1) + suffix]]));

describe("secondary and outline buttons on every car theme (PLAN-21)", () => {
  it.each(cases)("%s, %s: text 4.5:1 and edge 3:1", (_name, _state, classes) => {
    for (const [theme, colours] of themes) {
      const { text, edge } = measure(classes, colours);
      expect.soft(text, `${theme} text`).toBeGreaterThanOrEqual(4.5);
      expect.soft(edge, `${theme} edge`).toBeGreaterThanOrEqual(3);
    }
  });

  it("the border does not change the button's size: padding plus border equals the primary button's padding", () => {
    const secondary = mount("btn-secondary");
    const outline = mount("dashboard-action dashboard-action--outline");
    const total = (el) => declared(el, "padding").split(" ").map((side) => parseInt(side, 10) + parseInt(declared(el, "border") ?? "0", 10));
    expect(total(secondary)).toEqual([12, 24]);
    expect(declared(mount("btn-primary"), "padding")).toBe("12px 24px");
    expect(total(outline)).toEqual([8, 12]);
    expect(declared(mount("dashboard-action"), "padding")).toBe("8px 12px");
  });

  it("a secondary button never has the text input's fill, so it cannot be taken for a field", () => {
    expect(rules.find((r) => r.selector === 'input[type="text"]').decls["background-color"]).toBe("var(--color-input-bg)");
    for (const classes of ["btn-secondary", "btn-secondary btn-secondary--sm", "dashboard-action dashboard-action--outline"]) {
      expect(declared(mount(classes), "background-color"), classes).toBe("transparent");
    }
  });
});
