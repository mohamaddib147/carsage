// Guards public/_headers (Netlify headers). Two rules:
// - /assets/*: only the hashed files Vite writes there get a year-long immutable
//   cache. index.html and the unhashed files in public/ must never be matched, or
//   a deploy would not reach visitors until their cached copy expired.
// - /*: the security headers on every response, with the Content-Security-Policy
//   kept report-only and scripts never allowed inline.
//
// Read from disk (tests run from the frontend folder, like every npm script).

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const text = readFileSync("public/_headers", "utf8");

// Netlify's format: an unindented line is a path, indented lines below it are its
// headers, and lines starting with # are comments.
const rules = [];
for (const line of text.split(/\r?\n/)) {
  if (!line.trim() || line.trim().startsWith("#")) continue;
  if (/^\s/.test(line)) {
    const [name, ...value] = line.trim().split(":");
    rules.at(-1).headers[name.trim().toLowerCase()] = value.join(":").trim();
  } else {
    rules.push({ path: line.trim(), headers: {} });
  }
}
const headersFor = (path) => rules.find((rule) => rule.path === path)?.headers;
const assets = headersFor("/assets/*");
const all = headersFor("/*");

/**
 * Splits a CSP header into its directives.
 * @param {string} policy - the header value
 * @returns {Record<string, string[]>} directive name -> its source list
 */
function parseCsp(policy) {
  return Object.fromEntries(
    policy
      .split(";")
      .map((part) => part.trim().split(/\s+/))
      .filter(([name]) => name)
      .map(([name, ...sources]) => [name, sources]),
  );
}

describe("public/_headers", () => {
  it("has exactly two rules: the hashed build output in /assets/, then every path", () => {
    expect(rules.map((rule) => rule.path)).toEqual(["/assets/*", "/*"]);
  });

  it("makes /assets/ files cacheable for a year and immutable, and sets nothing else on that rule", () => {
    expect(assets).toEqual({ "cache-control": "public, max-age=31536000, immutable" });
  });

  it("never caches index.html, the root, or the unhashed files in public/ (edge cases: a catch-all or broad rule would freeze a deploy)", () => {
    const matches = (path, pattern) =>
      new RegExp("^" + pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$").test(path);
    for (const path of ["/", "/index.html", "/favicon.svg", "/og-image.png", "/robots.txt", "/sitemap.xml", "/_redirects", "/_headers", "/dashboard"]) {
      expect(matches(path, "/assets/*"), path).toBe(false);
    }
    expect(matches("/assets/index-DydNaJ1N.js", "/assets/*")).toBe(true);
    expect(matches("/assets/Mercedes-Benz-Logo-BWY0Tt1E.png", "/assets/*")).toBe(true);
    // The catch-all rule matches index.html, so it must never carry a cache header.
    expect(all["cache-control"]).toBeUndefined();
  });

  it("sets the basic security headers on every path", () => {
    expect(all["x-content-type-options"]).toBe("nosniff");
    expect(all["referrer-policy"]).toBe("strict-origin-when-cross-origin");
    expect(all["x-frame-options"]).toBe("DENY");
  });

  it("keeps the camera for this origin and turns geolocation and the microphone off", () => {
    const features = Object.fromEntries(all["permissions-policy"].split(",").map((part) => part.trim().split("=")));
    expect(features.camera).toBe("(self)");
    expect(features.geolocation).toBe("()");
    expect(features.microphone).toBe("()");
    expect(Object.entries(features).filter(([, allow]) => allow !== "()")).toEqual([["camera", "(self)"]]);
  });

  it("only reports CSP violations for now: no enforcing header, and the report-only header appears once", () => {
    expect(all["content-security-policy"]).toBeUndefined();
    // The parser above keeps only the last of two same-named lines, so count them in the raw text.
    expect(text.match(/^\s+Content-Security-Policy-Report-Only:/gim)).toHaveLength(1);
  });

  it("pins the exact Content-Security-Policy", () => {
    expect(parseCsp(all["content-security-policy-report-only"])).toEqual({
      "default-src": ["'self'"],
      "script-src": ["'self'"],
      "style-src": ["'self'"],
      "img-src": ["'self'", "blob:", "https://ehjvbkhoafldqfsivtrn.supabase.co", "https://maps.googleapis.com", "https://img.youtube.com"],
      "font-src": ["'self'"],
      "connect-src": ["'self'", "https://ehjvbkhoafldqfsivtrn.supabase.co", "https://carsage-cp21.onrender.com", "https://places.googleapis.com"],
      "object-src": ["'none'"],
      "base-uri": ["'self'"],
      "form-action": ["'self'"],
      "frame-ancestors": ["'none'"],
    });
  });

  it("never lets scripts run inline or from eval, and never falls back to a wildcard (invalid-policy guard)", () => {
    const csp = parseCsp(all["content-security-policy-report-only"]);
    for (const directive of ["script-src", "default-src"]) {
      expect(csp[directive]).not.toContain("'unsafe-inline'");
      expect(csp[directive]).not.toContain("'unsafe-eval'");
    }
    for (const sources of Object.values(csp)) {
      expect(sources).not.toContain("*");
      expect(sources).not.toContain("https:");
    }
  });
});
