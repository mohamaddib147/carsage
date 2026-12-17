// CAR-82: asset weight guards. public/favicon.svg is downloaded by every first visit for the tab icon; it was 343 kB because two of its four traced paths
// were display="none" (never drawn) and the others carried far more points than a 16 to 48 px icon can show. This keeps it small and intact (the two
// drawn paths, the dark-mode swap, an accessible title), keeps the design-source copy in src/assets identical to it, and fails if an unreferenced
// image is left in src/assets (the files removed in CAR-82 were unreferenced by any import or url()).
// Read from disk (tests run from the frontend folder, like every npm script).

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const favicon = readFileSync("public/favicon.svg", "utf8");

describe("public/favicon.svg (CAR-82)", () => {
  it("is 5 kB or less", () => {
    expect(statSync("public/favicon.svg").size).toBeLessThanOrEqual(5000);
  });

  it("is two drawn paths only: no hidden (display none) path left to download", () => {
    const markup = favicon.replace(/<!--[\s\S]*?-->/g, "");
    expect(markup).not.toMatch(/display\s*=\s*"none"/);
    expect(markup.match(/<path\b/g)).toHaveLength(2);
  });

  // Blueprint remodel: the compact speedometer mark (open C, gold needle) on its own dark green tile, which reads on
  // light and dark tabs alike, so the old dark-mode colour swap is no longer needed.
  it("keeps its look: the Blueprint tile, the light C, the gold needle and an accessible title", () => {
    expect(favicon).toMatch(/<rect width="64" height="64" rx="14" fill="#003d36"\/>/);
    expect(favicon).toMatch(/<path fill="#fffdf6"/);
    expect(favicon).toMatch(/<path fill="#ffd16b"/);
    expect(favicon).toMatch(/viewBox="0 0 64 64"/);
    expect(favicon).toMatch(/<title id="faviconTitle">CarSage<\/title>/);
    expect(favicon).toMatch(/aria-labelledby="faviconTitle"/);
  });

  it("src/assets/favicon-icon.svg, the design-source copy index.html describes, is byte-identical", () => {
    expect(readFileSync("src/assets/favicon-icon.svg", "utf8")).toBe(favicon);
  });

  it("index.html still points at /favicon.svg as an SVG icon", () => {
    expect(readFileSync("index.html", "utf8")).toMatch(/<link rel="icon" type="image\/svg\+xml" href="\/favicon\.svg" \/>/);
  });
});

describe("no unreferenced image in src/assets (CAR-82)", () => {
  function sourceFiles(dir) {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return name === "assets" ? [] : sourceFiles(path);
      return /\.(jsx?|css)$/.test(name) && !/\.test\./.test(name) ? [path] : [];
    });
  }
  const code = sourceFiles("src").map((file) => readFileSync(file, "utf8")).join("\n");
  const assets = readdirSync("src/assets").filter((name) => statSync(join("src/assets", name)).isFile());
  // favicon-icon.svg is the design-source copy of public/favicon.svg (asserted identical above), not imported by code.
  const NOT_IMPORTED_ON_PURPOSE = new Set(["favicon-icon.svg"]);

  it("found the real assets", () => {
    expect(assets).toEqual(expect.arrayContaining(["carsage-on-green.svg", "carsage-on-white.svg", "symbol-on-white.svg", "Mercedes-Benz-Logo.png", "favicon-icon.svg"]));
  });

  // PLAN-03: a 249 kB 3840x2160 PNG once shipped for a 32px badge. SVGs are excluded: the texture and logos are larger on purpose.
  it.each(assets.filter((name) => /\.(png|jpe?g|gif|webp|avif)$/i.test(name)))("%s, a raster image, is 15 kB or less", (name) => {
    expect(statSync(join("src/assets", name)).size).toBeLessThanOrEqual(15000);
  });

  it("the Mercedes badge stays its own file (Vite embeds anything under 4 kB in the chunk every make downloads)", () => {
    expect(readFileSync("src/theme/BrandBadge.jsx", "utf8")).toContain("Mercedes-Benz-Logo.png?no-inline\"");
  });

  it.each(assets)("%s is imported by code or used in a stylesheet (or is the documented favicon copy)", (name) => {
    if (NOT_IMPORTED_ON_PURPOSE.has(name)) return;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    expect(code).toMatch(new RegExp(`(?:from\\s+|import\\s+|url\\()["']?[^"')\\n]*${escaped}`));
  });
});

// Blueprint remodel: the hero illustrations live in src/assets/blueprint, hashed and cached for a year. They are large on
// purpose, so they are not held to the 15 kB badge rule above, but each stays within what the handoff shipped.
describe("Blueprint hero artwork (remodel)", () => {
  const dir = "src/assets/blueprint";
  const art = readdirSync(dir);
  const heroes = readFileSync("src/lib/heroes.js", "utf8");

  it("has the 16 handoff WebPs plus the two smaller Landing copies, and nothing else (no PNG or embedded-PNG SVG copies)", () => {
    expect(art).toHaveLength(18);
    expect(art).toEqual(expect.arrayContaining(["01-landing-768.webp", "01-landing-1152.webp"]));
    for (const name of art) expect(name).toMatch(/^\d\d-[a-z0-9-]+\.webp$/);
  });

  it.each(art)("%s is imported by lib/heroes.js", (name) => {
    expect(heroes).toContain(`../assets/blueprint/${name}"`);
  });

  it.each(art)("%s is 140 kB or less (the landing sedan, the one wide cover image, 440 kB, and its 1152 px copy 200 kB)", (name) => {
    const limit = { "01-landing.webp": 440000, "01-landing-1152.webp": 200000 }[name] ?? 140000;
    expect(statSync(join(dir, name)).size).toBeLessThanOrEqual(limit);
  });
});

// The social preview (Blueprint remodel): a 1200x630 PNG that the Open Graph and Twitter tags describe with matching
// absolute URLs, size and alt text.
describe("public/og-image.png social preview", () => {
  const html = readFileSync("index.html", "utf8");
  const meta = (attr, name) => new RegExp(`<meta ${attr}="${name}" content="([^"]*)"`).exec(html)?.[1];

  it("is a 1200x630 PNG under 1 MB", () => {
    const png = readFileSync("public/og-image.png");
    expect(png.subarray(1, 4).toString()).toBe("PNG");
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1200, 630]);
    expect(png.length).toBeLessThan(1024 * 1024);
  });

  it("the Open Graph and Twitter tags point at it with its size and the same alt text", () => {
    const url = "https://carsage.netlify.app/og-image.png";
    expect(meta("property", "og:image")).toBe(url);
    expect(meta("name", "twitter:image")).toBe(url);
    expect(meta("name", "twitter:card")).toBe("summary_large_image");
    expect([meta("property", "og:image:width"), meta("property", "og:image:height")]).toEqual(["1200", "630"]);
    expect(meta("property", "og:image:alt")).toMatch(/^CarSage: Know your costs\./);
    expect(meta("name", "twitter:image:alt")).toBe(meta("property", "og:image:alt"));
  });
});

// Approved page and sharing copy (Blueprint release). The description keeps its typographic apostrophe (U+2019), and the title's
// ampersand is escaped in the HTML.
describe("index.html page and sharing metadata", () => {
  const html = readFileSync("index.html", "utf8");
  const meta = (attr, name) => new RegExp(`<meta\\s+${attr}="${name}"\\s+content="([^"]*)"`).exec(html)?.[1];
  const DESCRIPTION = "Estimate trip costs with Lebanon\u2019s fuel prices, track fill-ups and expenses, and stay ahead of car maintenance. Free for drivers in Lebanon.";
  const SHARE_TITLE = "CarSage | Know your costs. Stay ahead of repairs.";

  it("has the approved page title and meta description", () => {
    expect(/<title>([^<]*)<\/title>/.exec(html)[1]).toBe("CarSage | Fuel Costs &amp; Car Maintenance in Lebanon");
    expect(meta("name", "description")).toBe(DESCRIPTION);
  });

  it("has the approved Open Graph and Twitter title and description", () => {
    expect(meta("property", "og:title")).toBe(SHARE_TITLE);
    expect(meta("name", "twitter:title")).toBe(SHARE_TITLE);
    expect(meta("property", "og:description")).toBe(DESCRIPTION);
    expect(meta("name", "twitter:description")).toBe(DESCRIPTION);
  });

  it("declares UTF-8 first and keeps none of the old tagline (edge case)", () => {
    expect(html).toMatch(/<head>\s*<meta charset="UTF-8" \/>/);
    expect(html).not.toMatch(/Mindful Driver|Everything about your car/);
  });
});
