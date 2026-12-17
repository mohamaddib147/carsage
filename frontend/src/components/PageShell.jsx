// Shared layout for the signed-in app pages, the legal pages and the 404 page (Blueprint remodel): the view's hero
// (BlueprintHero, which carries the page's only h1) followed by the white panel that overlaps the hero's bottom edge
// and holds the page's real React content. Every state of a page (loading, no car, error, ready) passes the same
// `art`, so the illustration never swaps while data loads.

import BlueprintHero from "./BlueprintHero.jsx";

/**
 * Renders a page's hero and content panel.
 * @param {{ art: string, title?: import('react').ReactNode, heroText?: import('react').ReactNode, description?: string, children?: import('react').ReactNode }} props
 *   art: the handoff asset id (lib/heroes.js) for the hero copy, artwork and layout.
 *   title / heroText: override the hero's heading / description (the legal pages' real dates).
 *   description: a state message for the top of the panel ("Add a car before ..."); omitted when empty.
 * @returns {JSX.Element}
 */
function PageShell({ art, title, heroText, description, children }) {
  return (
    <div className="bp-page">
      <BlueprintHero art={art} heading={title} description={heroText} />
      <section className="page-shell bp-panel">
        {description && <p className="page-shell__description">{description}</p>}
        {children}
      </section>
    </div>
  );
}

export default PageShell;
