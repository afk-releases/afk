// @vitest-environment jsdom
//
// AFK-2052, Q8. The Delivery lead's cards read as accessible to axe: the
// notice above its Sessions while its balance standard waits on you, and its
// last day with upkeep's order, the incidents it checked and the filers it
// asked.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DeliveryLeadDay } from "./DeliveryLeadCards";
import { expectAccessible } from "./test-a11y";

const view: { day: DeliveryLeadDay | null } = { day: null };
vi.mock("@/lib/client-data", () => ({ useDetail: () => ({ data: view.day, refresh: () => {} }) }));

const { DeliveryLeadDayCard, DeliveryLeadNotice } = await import("./DeliveryLeadCards");

afterEach(cleanup);

const at = "2026-10-20T08:00:00.000Z";
const ask = (todoId: string, ref: string, answer: "applies" | "changed" | "no_longer" | null) => ({
  id: `ask-${todoId}`,
  productId: "p1",
  todoId,
  filerSessionId: "s-filer",
  batch: "b1",
  kind: "stale" as const,
  why: "Sat unmoved for two weeks",
  askedBySessionId: "s-lead",
  askedAt: at,
  answer,
  answerLine: answer ? "Still wanted for the fixture flow" : null,
  answeredBySessionId: answer ? "s-filer" : null,
  answeredAt: answer ? at : null,
  leadActs: false,
  actedAt: null,
  actedBySessionId: null,
  ref,
  title: `Fixture todo ${ref}`,
  judged: false,
  dead: null,
});

const day: DeliveryLeadDay = {
  standard: { id: "doc-1", acceptedAt: at },
  draftedAt: at,
  order: {
    at,
    total: 5,
    entries: [1, 2, 3, 4, 5].map((n) => ({ todoId: `t${n}`, ref: `FIX-${n}`, why: `Reason ${n}`, title: `Fixture upkeep ${n}` })),
  },
  checks: [
    { id: "c1", productId: "p1", todoId: "t9", sessionId: "s-lead", live: true, why: "Still breaks the example build", createdAt: at, ref: "FIX-9", title: "Example incident" },
    { id: "c2", productId: "p1", todoId: "t10", sessionId: "s-lead", live: false, why: "Fixed upstream", createdAt: at, ref: "FIX-10", title: "Old incident" },
  ],
  asks: [
    { filer: "Fixture exploration", filerSessionId: "s-filer", unwoken: false, todos: [ask("t11", "FIX-11", "applies"), ask("t12", "FIX-12", null)] },
    { filer: "You", filerSessionId: null, unwoken: false, todos: [ask("t13", "FIX-13", null)] },
  ],
};

describe("the Delivery lead's cards", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    // The notice shows only while no standard is accepted; the day card shows a full day.
    view.day = { ...day, standard: null };
    render(<DeliveryLeadNotice productId="p1" productSlug="fixture" />);
    await expectAccessible(document.body, "DeliveryLeadCards");
    cleanup();
    view.day = day;
    render(<DeliveryLeadDayCard productId="p1" productSlug="fixture" />);
    await expectAccessible(document.body, "DeliveryLeadCards");
  });

  // AFK-7231: the notice names the First draft in the Inbox, never a card.
  it("says its balance standard comes to the Inbox as a First draft", () => {
    view.day = { ...day, standard: null, draftedAt: null };
    render(<DeliveryLeadNotice productId="p1" productSlug="fixture" />);
    expect(document.body.textContent).toContain("puts it in your Inbox as a First draft");
    expect(document.body.textContent).not.toMatch(/\bcard\b/i);
  });

  it("sends the rest of upkeep's order to Plan's upkeep row, unfolded (AFK-3593)", () => {
    view.day = day;
    render(<DeliveryLeadDayCard productId="p1" productSlug="fixture" />);
    expect(screen.getByRole("link", { name: "The rest, on Plan" }).getAttribute("href")).toBe("/p/fixture/plan?unfold=upkeep");
  });
});
