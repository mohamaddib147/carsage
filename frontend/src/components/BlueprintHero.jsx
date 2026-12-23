// The Blueprint hero (remodel): the dark green band under the header with the view's eyebrow, its one h1 and a short
// description as live text, and the view's illustration as a decorative image (alt=""). Copy and artwork come from
// lib/heroes.js. Four layouts from the handoff: "landing" (wide frame, cover image), "inside" (app pages; a white
// panel overlaps the bottom edge, see PageShell), "account" (auth pages; the illustration sits under the copy and the
// form card in `aside` sits on the right), "not-found" (copy and a way home, no panel).

import { HEROES } from "../lib/heroes.js";
import { t } from "../i18n/index.js";

/**
 * Renders one view's hero.
 * @param {{
 *   art: keyof typeof HEROES,
 *   heading?: import('react').ReactNode,
 *   description?: import('react').ReactNode,
 *   children?: import('react').ReactNode,
 *   aside?: import('react').ReactNode,
 * }} props
 *   art: the handoff asset id ("02-dashboard"), which picks the copy, the image and the layout.
 *   heading / description: override the handoff copy (the legal pages pass their real "Last updated" date).
 *   children: actions under the copy (Landing and 404 buttons).
 *   aside: the account layout's form card.
 * @returns {JSX.Element}
 */
function BlueprintHero({ art, heading, description, children, aside }) {
  const hero = HEROES[art];
  const text = description ?? t(hero.description);
  return (
    <section className={`bp-hero bp-hero--${hero.layout}`}>
      <div className="bp-hero__frame">
        <div className="bp-hero__intro">
          <p className="bp-hero__eyebrow">{t(hero.eyebrow)}</p>
          <h1 className="bp-hero__title">{heading ?? t(hero.heading)}</h1>
          {text && <p className="bp-hero__text">{text}</p>}
          {children}
        </div>
        <div className="bp-hero__wall">
          {/* Decorative: the heading says what the page is. The size attributes reserve the box before it loads.
              srcSet and sizes come before src so the browser never starts the fallback download first. */}
          <img
            srcSet={hero.srcSet}
            sizes={hero.sizes}
            src={hero.src}
            alt=""
            width={hero.width}
            height={hero.height}
            decoding="async"
            fetchPriority={hero.layout === "landing" ? "high" : undefined}
          />
        </div>
        {aside && <div className="bp-hero__aside">{aside}</div>}
      </div>
    </section>
  );
}

export default BlueprintHero;
