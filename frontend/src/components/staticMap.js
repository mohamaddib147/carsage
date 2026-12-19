const STATIC_MAP_URL = "https://maps.googleapis.com/maps/api/staticmap";
// The frame requested from Google. Static Maps picks the largest whole zoom
// level that fits the whole route, so a very wide banner (the old 640x160)
// wasted a lot of sea/land on a north-south route; ~2:1 lets it zoom in
// tighter. The CSS box uses this same ratio (index.css .route-map) so the
// image is shown whole, never cropped.
const MAP_SIZE = "640x300";
// Static Maps rejects URLs over 16,384 characters; stay safely under it.
const MAX_URL_LENGTH = 16000;

/**
 * Builds the Static Maps URL for a route, or null if it can't be built.
 * @param {string} origin - may be empty (destination-only marker then)
 * @param {string} destination
 * @param {string} apiKey
 * @param {string | null} [polyline] - encoded overview polyline of the
 *   driving route (from the backend); omitted -> markers only
 * @returns {string | null}
 */
export function buildStaticMapUrl(origin, destination, apiKey, polyline) {
  if (!apiKey || !destination?.trim()) return null;

  const from = origin?.trim();
  const to = destination.trim();
  const build = (withRoute) =>
    [
      `size=${MAP_SIZE}`,
      "scale=2",
      "maptype=roadmap",
      ...(from
        ? [`markers=${encodeURIComponent(`color:0x00594C|label:A|${from}`)}`]
        : []),
      `markers=${encodeURIComponent(`color:0xC9A24B|label:B|${to}`)}`,
      ...(withRoute
        ? [`path=${encodeURIComponent(`color:0x00594Cff|weight:4|enc:${polyline}`)}`]
        : []),
      `key=${encodeURIComponent(apiKey)}`,
    ].join("&");

  let query = build(Boolean(polyline));
  if (polyline && `${STATIC_MAP_URL}?${query}`.length > MAX_URL_LENGTH) {
    query = build(false);
  }
  return `${STATIC_MAP_URL}?${query}`;
}
