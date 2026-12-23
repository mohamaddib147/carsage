// Checks the Arabic dictionary against the code: every text passed to t() or rich() has an Arabic entry, no entry is
// left over, and each translation keeps the English text's "{0}" values and "<0>" elements. Also the backend's own
// messages, the plural forms, and that English output never changes.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parseAst } from "vite";
import { afterEach, describe, expect, it } from "vitest";
import ar from "./ar.js";
import { dateLocale, keepOrder, rich, setDictionaryForTests, t, translateServerMessage } from "./index.js";
import { HEROES } from "../lib/heroes.js";

/** Every .js/.jsx source file, tests left out. */
function sources(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "i18n" ? [] : sources(path);
    return /\.jsx?$/.test(entry.name) && !entry.name.includes(".test.") ? [path] : [];
  });
}

/** The keys of every t("..."), t`...` and rich("...") call in the app. */
function usedKeys() {
  const keys = new Set();
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach(visit);
    if (node.type === "CallExpression" && ["t", "rich"].includes(node.callee.name) && typeof node.arguments[0]?.value === "string") {
      keys.add(node.arguments[0].value);
    }
    if (node.type === "TaggedTemplateExpression" && node.tag.name === "t") {
      keys.add(node.quasi.quasis.map((part) => part.value.cooked).reduce((key, part, index) => `${key}{${index - 1}}${part}`));
    }
    Object.values(node).forEach(visit);
  };
  for (const path of sources("src")) visit(parseAst(readFileSync(path, "utf8"), { lang: "jsx" }));
  return keys;
}

const slots = (text) => [...new Set(text.match(/\{\d+\}|<\d+>/g) ?? [])].sort();
const keys = usedKeys();

afterEach(() => setDictionaryForTests(null));

describe("the Arabic dictionary", () => {
  it("finds the app's texts", () => expect(keys.size).toBeGreaterThan(700));

  it("has an entry for every text on screen", () => {
    const headings = Object.values(HEROES).flatMap((hero) => [hero.eyebrow, hero.heading, hero.description]);
    const labels = ["Gasoline", "Diesel", "Hybrid", "Electric", "Other", "Automatic", "Manual", "Oil change", "Tire rotation", "Brake check",
      "Vehicle inspection", "Insurance renewal", "/km", "/L", "/20 L"];
    const missing = [...keys, ...headings, ...labels].filter((key) => key && key !== "CarSage" && !Object.hasOwn(ar, key));
    expect(missing).toEqual([]);
  });

  it("has an entry for every fixed message the backend sends", () => {
    const findings = readFileSync("../backend/app/services/photo_findings.py", "utf8");
    const sentences = [...findings.matchAll(/^ {4}"\w+": "([A-Z][^"]+\.)",$/gm)].map((match) => match[1]);
    expect(sentences.length).toBeGreaterThan(15);
    expect(sentences.filter((sentence) => !ar[sentence])).toEqual([]);
  });

  it("keeps every value and element of the English text", () => {
    const changed = Object.entries(ar)
      .filter(([, value]) => typeof value === "string")
      .filter(([key, value]) => String(slots(key)) !== String(slots(value)))
      .map(([key]) => key);
    // These two leave out an English-only word ("completions", "it" or "them") that Arabic does not need.
    expect(changed).toEqual([
      "Saved, but {0} be attached. You can add {1} from History.",
      "Delete {0} and its history ({1} {2})? This can't be undone.",
    ]);
  });
});

describe("t and rich", () => {
  it("return the English text unchanged without a dictionary", () => {
    expect(t("Save")).toBe("Save");
    expect(t`${3} km left`).toBe("3 km left");
    expect(keepOrder("2020 Kia Rio")).toBe("2020 Kia Rio");
    expect(dateLocale("en-GB")).toBe("en-GB");
    expect(renderToStaticMarkup(createElement("p", null, rich("See <0>Expenses</0> for {1}.", createElement("b"), 5)))).toBe("<p>See <b>Expenses</b> for 5.</p>");
  });

  it("use the Arabic text, and the English one when an entry is missing", () => {
    setDictionaryForTests(ar);
    expect(document.documentElement.dir).toBe("rtl");
    expect(t("Save")).toBe("حفظ");
    expect(t("My own note")).toBe("My own note");
    expect(t("constructor")).toBe("constructor");
    expect(t`${"84,120"} km`).toBe("84,120 كم");
    expect(renderToStaticMarkup(createElement("p", null, rich("Couldn't load your maintenance right now. See <0>Maintenance</0>.", createElement("b")))))
      .toBe("<p>تعذّر تحميل الصيانة حاليًا. راجع <b>الصيانة</b>.</p>");
  });

  it("keep a Latin name in its own order inside an Arabic sentence", () => {
    setDictionaryForTests(ar);
    expect(t` for ${"2020 Kia Rio"}`).toBe(" لسيارة \u20682020 Kia Rio\u2069");
  });

  it.each([[1, "باقٍ يوم واحد"], [2, "باقٍ يومين"], [5, "باقٍ 5 أيام"], [11, "باقٍ 11 يومًا"], [100, "باقٍ 100 يوم"], [103, "باقٍ 103 أيام"]])(
    "use the right plural for %s",
    (n, text) => {
      setDictionaryForTests(ar);
      expect(t`${n} ${"days"} left`).toBe(text);
    },
  );

  it("translate a backend message, also one with a number in it, and leave an unknown one alone", () => {
    setDictionaryForTests(ar);
    expect(translateServerMessage("Car not found.")).toBe("السيارة غير موجودة.");
    expect(translateServerMessage("You've reached today's limit of 20 for this feature. It resets at midnight Beirut time.")).toContain("(20)");
    expect(translateServerMessage("Something new")).toBe("Something new");
  });
});
