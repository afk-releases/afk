// @vitest-environment jsdom
//
// AFK-4028. An incident in Up next wears the incident badge where the item
// sits: beside its epic's pill, or alone in place of upkeep's chip, since an
// incident starts ahead of every item. Up next holds only open todos.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { UpNextCard as Card } from "@/lib/domain/route-contracts";
import UpNextCard from "./UpNextCard";
import { expectAccessible } from "./test-a11y";

afterEach(cleanup);

const EPIC = { ref: "FIX-1", label: "Docs", colour: "green" as const, title: "Docs", productId: "p1" };

function card(over: Partial<Card> = {}, incident: string | null = null): Card {
  return {
    todo: { id: "id-FIX-10", ref: "FIX-10", title: "A resumed folder overwrites newer memory", kind: "defect", productId: "p1", incident },
    product: { id: "p1", name: "Fixture product" },
    item: { key: "upkeep", kind: "upkeep", ref: null, title: "Upkeep", epic: null },
    startsAt: null,
    ...over,
  };
}

const mount = (c: Card, named = false) =>
  render(<UpNextCard card={c} place={0} named={named} selected={false} onSelect={() => {}} />);
const badge = () => screen.queryByText("incident")?.closest("[title]") ?? null;

describe("the incident badge on an Up next card", () => {
  it("sits beside its epic's pill, ahead of it", async () => {
    mount(card({ item: { key: "epic:FIX-1", kind: "epic", ref: "FIX-1", title: "Docs", epic: EPIC } }, "memory reverts"));
    const b = badge()!;
    expect(b.getAttribute("title")).toBe("memory reverts");
    expect(b.className).toContain("bg-destructive-badge");
    const pill = screen.getByText("Docs");
    expect(b.parentElement!.contains(pill)).toBe(true);
    expect(b.compareDocumentPosition(pill) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await expectAccessible(document.body, "UpNextCard incident");
  });

  it("stands alone in place of upkeep's chip", () => {
    mount(card({}, "memory reverts"));
    expect(badge()!.parentElement!.children).toHaveLength(1);
    expect(screen.queryByText("Upkeep")).toBeNull();
  });

  it("gains the line for itself where the todo is its own item", () => {
    mount(card({ item: { key: "todo:FIX-10", kind: "todo", ref: "FIX-10", title: "x", epic: null } }, "memory reverts"));
    expect(badge()).not.toBeNull();
  });

  it("keeps a milestone's mark beside it", () => {
    mount(card({ item: { key: "m:FIX-2", kind: "milestone", ref: "FIX-2", title: "The line works", epic: null } }, "memory reverts"));
    expect(badge()!.parentElement!.textContent).toContain("The line works");
  });

  it("wears none once the mark is cleared, and upkeep keeps its chip", () => {
    mount(card());
    expect(badge()).toBeNull();
    expect(screen.getByText("Upkeep")).toBeTruthy();
  });
});

// AFK-3243. The card's link covers the item chip, so a title on it never
// shows: the mark is named for a screen reader, and the pane gives the ref.
describe("a milestone's or journey's chip on an Up next card", () => {
  it("names its mark and carries no title", () => {
    mount(card({ item: { key: "m:FIX-2", kind: "milestone", ref: "FIX-2", title: "The line works", epic: null } }));
    const mark = screen.getByRole("img", { name: "Milestone" });
    const chip = mark.parentElement!;
    expect(chip.textContent).toBe("The line works");
    expect(chip.closest("[title]")!.getAttribute("title")).toBe("Fixture product · FIX-10");
  });
});
