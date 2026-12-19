// Decorative static map banner for Trip Planner results (CAR-48): a single
// image from the Google Maps Static API with a marker at the origin and
// destination and the driving route between them. Deliberately NOT a
// live/interactive map — it is a plain <img>: no link, no pan/zoom, no
// controls (interactive maps and live GPS were explicitly cut from scope,
// see CLAUDE.md). The route is drawn from the encoded polyline the
// backend's Directions call already returns (path=enc:...), so it follows
// the real roads. With no polyline (or one too long for a URL) only the
// markers are shown — never a straight line, which would misrepresent the
// route.
//
// Purely additive: with no VITE_GOOGLE_MAPS_API_KEY, no destination, or if
// the image fails to load (bad key, Static Maps API not enabled, quota,
// offline), it renders nothing, so the cost/time/distance results next to
// it are never blocked or broken.

import { useState } from "react";
import { getPlacesApiKey } from "../lib/placesAutocomplete.js";

import { buildStaticMapUrl } from "./staticMap.js";

/**
 * @param {{ origin?: string, destination: string, polyline?: string | null }} props
 * @returns {JSX.Element | null}
 */
function RouteMapImage({ origin, destination, polyline }) {
  const url = buildStaticMapUrl(origin, destination, getPlacesApiKey(), polyline);
  // Remember which URL failed, so a later, different route gets a fresh try.
  const [failedUrl, setFailedUrl] = useState(null);

  if (!url || failedUrl === url) return null;

  return (
    <div className="route-map" data-testid="route-map">
      <img
        className="route-map__image"
        src={url}
        alt=""
        aria-hidden="true"
        draggable="false"
        onError={() => setFailedUrl(url)}
      />
    </div>
  );
}

export default RouteMapImage;
