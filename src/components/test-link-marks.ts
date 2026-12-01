import { expect } from "vitest";

/**
 * The marks a link wears (AFK-3735, the UX standard's *↗ opens a new tab,
 * and → goes to a page here*): ↗ (`ExternalLink`) only where the link opens a
 * new tab, and → (`ArrowRight`), at its end, only where it stays in this one.
 */
export function expectNewTab(link: Element) {
  expect(link.querySelector("svg.lucide-external-link")).not.toBeNull();
  expect(link.getAttribute("target")).toBe("_blank");
}

export function expectHere(link: Element) {
  expect(link.lastElementChild?.matches("svg.lucide-arrow-right")).toBe(true);
  expect(link.querySelector("svg.lucide-external-link, svg.lucide-arrow-up-right")).toBeNull();
  expect(link.getAttribute("target")).toBeNull();
}
