import { describe, expect, it } from "vitest";
import { explorationsFor } from "./exploration-sight";
import type { Exploration } from "./domain/sessions";
import type { Sight } from "./sight";

/* AFK-1594: a search's counts and its unmatched Open rows are cut as the rest is. */
describe("explorationsFor under a search", () => {
  const row = (id: string, product: string) =>
    ({ id, where: { id: product, name: product, altitude: "product" }, filed: [], epics: [], created: [], wake: null, wokenBy: null }) as unknown as Exploration;
  const sight: Sight = { all: null, clients: {}, products: { mine: "viewer" } } as unknown as Sight;

  it("keeps only the places and rows the person reads", () => {
    const cut = explorationsFor(
      {
        sessions: [row("a", "mine"), row("b", "theirs")],
        counts: { "product:mine": { open: 1, delivering: 0, done: 0 }, "product:theirs": { open: 1, delivering: 0, done: 0 } },
        found: { "product:mine": { open: 0, delivering: 0, done: 0 }, "product:theirs": { open: 0, delivering: 0, done: 0 } },
        unmatched: ["a", "b"],
      },
      sight,
    );
    expect(cut.sessions.map((s) => s.id)).toEqual(["a"]);
    expect(Object.keys(cut.found ?? {})).toEqual(["product:mine"]);
    expect(cut.unmatched).toEqual(["a"]);
  });
});
