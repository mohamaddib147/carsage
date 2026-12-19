/**
 * Strips everything but digits (and, if allowed, the first ".") from text.
 * @param {string} text
 * @param {boolean} allowDecimal
 * @returns {string}
 */
export function sanitizeNumberString(text, allowDecimal) {
  const stripped = text.replace(allowDecimal ? /[^\d.]/g : /[^\d]/g, "");
  if (!allowDecimal) return stripped;
  const dot = stripped.indexOf(".");
  if (dot === -1) return stripped;
  return stripped.slice(0, dot + 1) + stripped.slice(dot + 1).replace(/\./g, "");
}

/**
 * Adds thousand separators to the integer part of a raw number string,
 * leaving any decimal part (and a trailing ".") exactly as typed.
 * @param {string} raw - e.g. "140500", "43.5", "1234."
 * @returns {string} e.g. "140,500", "43.5", "1,234."
 */
export function formatNumberString(raw) {
  if (!raw) return "";
  const [integerPart, ...rest] = raw.split(".");
  const grouped = integerPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return rest.length > 0 ? `${grouped}.${rest.join("")}` : grouped;
}
