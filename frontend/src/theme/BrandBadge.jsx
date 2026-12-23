// Brand-identifying badge (CAR-55; CAR-55 follow-up, mentor feedback, no
// Jira task): shows the car manufacturer's real logo mark at a small
// icon size next to a car's name — never as a large background,
// watermark, or decorative element, per the scoping in CAR-55's own Jira
// description. Two sources, checked in order:
//  1. RASTER_LOGOS — a user-supplied logo image file, for a brand
//     simple-icons doesn't carry (currently just Mercedes-Benz).
//  2. carBrandIcons.js — CC0-licensed SVG redraws via simple-icons, for
//     every other mapped make it has (Toyota, Honda, BMW, Ferrari, Audi,
//     Volkswagen, Tesla).
// Falls back to a generic colored-circle initial for a mapped make with
// neither, or renders nothing for an unrecognized/missing make, so it
// never implies a false or missing match.

// ?no-inline: at this size Vite would otherwise embed it in the shared chunk, so every make would download it.
import { RASTER_LOGOS } from "./brandAssets.js";
import { getBrandTheme, DEFAULT_THEME } from "./carBrandThemes.js";
import { getBrandIcon } from "./carBrandIcons.js";
import { t } from "../i18n/index.js";

function BrandBadge({ make, size = 20 }) {
  if (!make) return null;
  const rasterLogo = RASTER_LOGOS[make.trim().toLowerCase()];
  const icon = getBrandIcon(make);
  const theme = getBrandTheme(make);
  if (!rasterLogo && !icon && theme === DEFAULT_THEME) return null;

  if (rasterLogo) {
    return (
      <img
        src={rasterLogo}
        alt={t`${make} logo`}
        aria-label={t`${make} brand badge`}
        width={size}
        height={size}
        className="brand-badge brand-badge--logo"
        style={{ objectFit: "contain" }}
      />
    );
  }

  if (icon) {
    return (
      <svg
        role="img"
        aria-label={t`${make} brand badge`}
        viewBox="0 0 24 24"
        width={size}
        height={size}
        className="brand-badge brand-badge--logo"
      >
        <path d={icon.path} fill={`#${icon.hex}`} />
      </svg>
    );
  }

  return (
    <span
      className="brand-badge"
      style={{ backgroundColor: theme["--color-primary"], width: size, height: size }}
      title={make}
      aria-label={t`${make} brand badge`}
    >
      {make.trim().charAt(0).toUpperCase()}
    </span>
  );
}

export default BrandBadge;
