// The app's language (English or Arabic) and the t() / rich() functions every visible text goes through. The English
// text is the key: English needs no dictionary, and a text missing from i18n/ar.js shows in English, never as a code.
// The dictionary is a separate file, downloaded only by people who chose Arabic, before the first screen renders.

import { cloneElement } from "react";

const STORAGE_KEY = "carsage-language";

/** Reads the saved language. English when nothing is saved or storage is blocked. */
function readLanguage() {
  try {
    return localStorage.getItem(STORAGE_KEY) === "ar" ? "ar" : "en";
  } catch {
    return "en";
  }
}

/** Downloads the Arabic texts. If that fails the app opens in English rather than not at all. */
async function loadArabic() {
  try {
    return (await import("./ar.js")).default;
  } catch {
    return null;
  }
}

let dictionary = readLanguage() === "ar" ? await loadArabic() : null;

/** "ar" or "en": the language on screen. It is fixed until the page reloads (see switchLanguage). */
export let language = dictionary ? "ar" : "en";

/** Sets the page's language and direction, so CSS, screen readers and the browser follow it. */
function applyToPage() {
  if (typeof document === "undefined") return;
  document.documentElement.lang = language;
  document.documentElement.dir = language === "ar" ? "rtl" : "ltr";
}
applyToPage();

/**
 * Saves the other language and reloads. A reload, because texts are also read once at start-up (labels, page titles).
 * @param {"en" | "ar"} next
 */
export function switchLanguage(next) {
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    return; // storage is blocked: a reload would only come back in the same language
  }
  window.location.reload();
}

/** A car name or an amount in dollars, kept in its own left-to-right order on the Arabic page. Unchanged in English. */
export function keepOrder(text) {
  return dictionary && text ? isolate(text) : text;
}

/** The locale for dates: Lebanon's Arabic month names with 1, 2, 3 digits, or the given English one. */
export function dateLocale(english) {
  return language === "ar" ? "ar-LB-u-nu-latn" : english;
}

/**
 * A message written by our backend, in the current language. A number in it (a limit) is matched as "{0}".
 * @param {string} message
 * @returns {string}
 */
export function translateServerMessage(message) {
  const number = /\d+/.exec(message)?.[0];
  return dictionary?.[message] ?? dictionary?.[message.replace(number, "{0}")]?.replace("{0}", number) ?? message;
}

/** Test helper: use a dictionary (or null for English) without a reload. */
export function setDictionaryForTests(next) {
  dictionary = next;
  language = next ? "ar" : "en";
  applyToPage();
}

/** Wraps a value that contains Latin letters or a $ so it keeps its own order inside an Arabic sentence. */
function isolate(value) {
  return typeof value === "string" && /[A-Za-z$]/.test(value) ? `\u2068${value}\u2069` : String(value ?? "");
}

/**
 * A text in the current language. Call it with a string, t("Save"), or as a template tag, t`${km} km left`, where the
 * key is "{0} km left". A dictionary entry may be a function of the values, for Arabic plurals.
 * @param {string | TemplateStringsArray} text
 * @param {...any} values
 * @returns {string}
 */
export function t(text, ...values) {
  if (typeof text === "string") {
    const entry = dictionary?.[text];
    return typeof entry === "string" ? entry : text;
  }
  const entry = dictionary?.[text.reduce((key, part, index) => `${key}{${index - 1}}${part}`)];
  if (typeof entry === "function") return entry(...values);
  if (entry) return entry.replace(/\{(\d+)\}/g, (_match, index) => isolate(values[index]));
  return String.raw({ raw: text }, ...values);
}

/**
 * A text with elements inside, for JSX: rich("See <0>Expenses</0> for {1}", <Link to="/expenses" />, name).
 * "<0>text</0>" puts the text in that element; "{1}" shows that value or element as it is.
 * @param {string} text
 * @param {...any} parts
 * @returns {import('react').ReactNode[]}
 */
export function rich(text, ...parts) {
  const entry = dictionary?.[text];
  const translated = typeof entry === "function" ? entry(...parts) : (entry ?? text);
  return translated.split(/(<\d+>.*?<\/\d+>|\{\d+\})/).map((piece, index) => {
    const tag = /^<(\d+)>(.*)<\/\d+>$/.exec(piece);
    if (tag) return cloneElement(parts[tag[1]], { key: index }, tag[2]);
    const slot = /^\{(\d+)\}$/.exec(piece);
    if (!slot) return piece;
    const part = parts[slot[1]];
    if (part?.props) return cloneElement(part, { key: index });
    return dictionary && typeof part === "string" ? isolate(part) : part;
  });
}
