import mercedesBenzLogo from "../assets/Mercedes-Benz-Logo.png?no-inline";
import { getBrandTheme, DEFAULT_THEME } from "./carBrandThemes.js";
import { getBrandIcon } from "./carBrandIcons.js";

export const RASTER_LOGOS = {
  "mercedes-benz": mercedesBenzLogo,
};

/**
 * True if BrandBadge would actually render something (a raster logo, an
 * icon-library logo, or the colored-initial fallback) for this make —
 * lets a caller (Car Profile's header icon) show its own placeholder
 * only when BrandBadge truly has nothing to show.
 * @param {string | null | undefined} make
 * @returns {boolean}
 */
export function hasBrandBadge(make) {
  if (!make) return false;
  return Boolean(
    RASTER_LOGOS[make.trim().toLowerCase()] ||
      getBrandIcon(make) ||
      getBrandTheme(make) !== DEFAULT_THEME,
  );
}
