// CarSage brand mark (Blueprint remodel): the outlined wordmark whose C is an open speedometer (19 ticks, gold needle,
// no numerals), and the square symbol on its own for small badges. Artwork comes from the approved handoff
// (Remodel/brand): carsage-on-green.svg on the dark header, carsage-on-white.svg on light surfaces (the footer),
// symbol-on-white.svg for the auth card badge. Every lettering stroke is a path, so an <img> renders it without fonts.
//
// Imported with ?no-inline: the files are under Vite's 4 kB inline limit, and a data: URI would be blocked by the
// Content-Security-Policy img-src (public/_headers), which allows 'self' and not data:.
// Size is set in CSS (.logo--wordmark / .logo--mark), so the header can follow the --bp-logo-width breakpoints.

import wordmarkOnGreen from "../assets/carsage-on-green.svg?no-inline";
import wordmarkOnWhite from "../assets/carsage-on-white.svg?no-inline";
import symbolOnWhite from "../assets/symbol-on-white.svg?no-inline";

/**
 * The CarSage logo image.
 * @param {{ onDark?: boolean, mark?: boolean, className?: string }} props
 *   onDark: the light-lettered wordmark for the dark green header.
 *   mark: the symbol alone, decorative (alt=""), for a caller whose surroundings already carry the name.
 * @returns {JSX.Element}
 */
function Logo({ onDark = false, mark = false, className = "" }) {
  const src = mark ? symbolOnWhite : onDark ? wordmarkOnGreen : wordmarkOnWhite;
  return (
    <img
      src={src}
      alt={mark ? "" : "CarSage"}
      className={`logo ${mark ? "logo--mark" : "logo--wordmark"} ${className}`.trim()}
      width={mark ? 64 : 331}
      height={mark ? 64 : 80}
    />
  );
}

export default Logo;
