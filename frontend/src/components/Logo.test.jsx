// Tests for the CarSage brand mark (Blueprint remodel): the outlined wordmark (green-surface and white-surface files)
// and the decorative square symbol. Size lives in CSS, the intrinsic width/height attributes reserve the aspect ratio.

import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import Logo from "./Logo.jsx";

describe("Logo", () => {
  it("renders the wordmark as one image named CarSage (normal case)", () => {
    render(<Logo />);
    const img = screen.getByRole("img", { name: "CarSage" });
    expect(img.tagName).toBe("IMG");
    expect(img.className).toContain("logo--wordmark");
  });

  it("reserves the wordmark's 331 x 80 aspect ratio, so nothing shifts while it loads", () => {
    render(<Logo />);
    const img = screen.getByRole("img", { name: "CarSage" });
    expect([img.getAttribute("width"), img.getAttribute("height")]).toEqual(["331", "80"]);
  });

  it("passes through an extra className alongside the base classes", () => {
    render(<Logo className="site-footer__logo" />);
    const img = screen.getByRole("img", { name: "CarSage" });
    expect(img.className).toContain("logo");
    expect(img.className).toContain("site-footer__logo");
  });

  it("onDark swaps in the green-surface file for the dark header", () => {
    const { unmount } = render(<Logo />);
    const lightSrc = screen.getByRole("img", { name: "CarSage" }).src;
    unmount();
    render(<Logo onDark />);
    const darkSrc = screen.getByRole("img", { name: "CarSage" }).src;
    expect(lightSrc).toMatch(/carsage-on-white/);
    expect(darkSrc).toMatch(/carsage-on-green/);
  });

  it("mark shows the square symbol alone, decorative, for a caller that already carries the name", () => {
    const { container } = render(<Logo mark />);
    const img = container.querySelector("img");
    expect(img.src).toMatch(/symbol-on-white/);
    expect(img.alt).toBe("");
    expect(img.className).toContain("logo--mark");
    expect(screen.queryByRole("img", { name: "CarSage" })).not.toBeInTheDocument();
  });
});
