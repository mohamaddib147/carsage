// Bundle budget guard (CAR-67): after `vite build`, fails (exit 1) if the
// JS every first visit downloads is over budget, or if Recharts has crept
// back into it, or if the build was made without the Supabase variables. "Initial JS" is the entry chunk plus the chunks index.html
// preloads with it (<link rel="modulepreload">). Sizes use Vite's units
// (1 kB = 1000 bytes) so they match the build log.
//
// Why the Supabase check: Vite bakes VITE_* variables in at build time. Without
// VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY the app stops at the missing-variables error in
// lib/supabaseClient.js and the entry chunk is about 22 kB smaller, so every budget can pass while
// measuring a different app. The client code is bundled either way, so it is the error text, which
// the build keeps only when a variable is missing, that gives the build away.
// Run: node scripts/check-bundle.mjs [buildDir]   (buildDir defaults to dist)

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

// Recorded after CAR-67 (entry 456.51 / 129.57, initial 505.51 / 146.92)
// plus 2%. Raise only on purpose, with the reason in the commit message.
// Raised once, after CAR-74 (entry 463.29 / 131.81, initial 512.29 / 149.16): the entry
// budget to 470 / 134. The entry chunk had grown 6.8 kB min / 2.2 kB gzip from real
// behaviour that has to load with the first screen (the theme follows the car, the signed-in
// redirect, the mobile menu), leaving 0.2 kB of gzip room. The ticket limit on the entry
// chunk is 480 / 150, so this stays well inside it. The initial budget is unchanged.
//
// CSS (added in CAR-75, decided 2026-10-22): 72 kB min and 13 kB gzip for the stylesheet(s) every first visit downloads.
// It was 64.7 / 10.9 when the budget was set; the design pass adds icons, motion and the Dashboard, so the budget is
// measured and reported in every ticket and enforced here from now on. Raising it needs the developer's approval.
//
// Raised once, after CAR-80 (CSS 72.03 / 12.24): the min budget to 73, approved 2026-10-23. D1 to D5 had used all of
// the original 72 (71.78 when D6 started), so the Landing refresh had nowhere to land. D6 paid for about 0.65 kB of
// its own additions by merging rules that were duplicated between the Landing cards, pillars, eyebrows and icon
// tiles, leaving +0.25 kB net. The gzip budget is unchanged and is the one visitors feel: it is still 0.76 kB clear.
const BUDGET = {
  entry: { minKB: 470, gzipKB: 134 },
  initial: { minKB: 516, gzipKB: 150 },
  css: { minKB: 73, gzipKB: 13 },
};

// A class name Recharts writes into the DOM; present in any chunk that bundles it.
const RECHARTS_MARKER = "recharts-wrapper";

// The default auth storage key (`sb-<project>-auth-token`) that only the Supabase client writes; apps read
// it back, so supabase-js keeps it stable across versions.
const SUPABASE_MARKER = "-auth-token";

// Start of the error lib/supabaseClient.js throws when a variable is missing. With both variables set the build
// removes that branch, so the text is in the bundle only when the app cannot start. checkBundle.test.js reads
// the real source, so rewording the error turns it red.
const MISSING_VARS_MARKER = "Missing VITE_SUPABASE_";

const buildDir = process.argv[2] ?? "dist";
const html = readFileSync(join(buildDir, "index.html"), "utf8");
const entryPath = /<script[^>]+type="module"[^>]+src="\/?([^"]+)"/.exec(html)?.[1];
if (!entryPath) {
  console.error(`check-bundle: no module <script> found in ${buildDir}/index.html`);
  process.exit(1);
}
const preloadPaths = [...html.matchAll(/<link[^>]+rel="modulepreload"[^>]+href="\/?([^"]+)"/g)].map((m) => m[1]);

/** Min and gzip size in kB (1000 bytes) of the given build files, and whether any bundles Recharts, the Supabase client or the missing-variables error. */
function measure(paths) {
  const files = paths.map((path) => readFileSync(join(buildDir, path)));
  const bytes = files.reduce((sum, file) => sum + file.length, 0);
  const gzipBytes = files.reduce((sum, file) => sum + gzipSync(file).length, 0);
  const hasRecharts = files.some((file) => file.toString("utf8").includes(RECHARTS_MARKER));
  const hasSupabase = files.some((file) => file.toString("utf8").includes(SUPABASE_MARKER));
  const missingVars = files.some((file) => file.toString("utf8").includes(MISSING_VARS_MARKER));
  return { minKB: bytes / 1000, gzipKB: gzipBytes / 1000, hasRecharts, hasSupabase, missingVars };
}

const cssPaths = [...html.matchAll(/<link[^>]+rel="stylesheet"[^>]+href="\/?([^"]+)"/g)].map((m) => m[1]);
if (cssPaths.length === 0) {
  console.error(`check-bundle: no stylesheet <link> found in ${buildDir}/index.html`);
  process.exit(1);
}
const sizes = { entry: measure([entryPath]), initial: measure([entryPath, ...preloadPaths]), css: measure(cssPaths) };
const problems = [];
for (const [name, size] of Object.entries(sizes)) {
  const budget = BUDGET[name];
  console.log(
    `${name}: ${size.minKB.toFixed(2)} kB min, ${size.gzipKB.toFixed(2)} kB gzip (budget ${budget.minKB} / ${budget.gzipKB})`,
  );
  if (size.minKB > budget.minKB) problems.push(`${name} min ${size.minKB.toFixed(2)} kB > ${budget.minKB} kB`);
  if (size.gzipKB > budget.gzipKB) problems.push(`${name} gzip ${size.gzipKB.toFixed(2)} kB > ${budget.gzipKB} kB`);
}
if (sizes.initial.hasRecharts) problems.push("Recharts is in the initial JS");
if (!sizes.initial.hasSupabase || sizes.initial.missingVars) {
  problems.push("this build was made without the Supabase variables (the client is missing from the initial JS, or the app stops at its missing-variables error), so its sizes mean nothing");
}

if (problems.length) {
  console.error(`check-bundle FAILED: ${problems.join("; ")}`);
  process.exit(1);
}
console.log("check-bundle OK");
