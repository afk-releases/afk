// @vitest-environment jsdom
//
// AFK-2804: where the week went, each of its four lists drawn with rows and
// held to axe at landing (Q8).

import { useState } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SpendItemRow, SpendScreen } from "@/lib/domain/chrome-status";
import SpendList from "./SpendList";
import { expectAccessible } from "./test-a11y";

let tab = "todos";

vi.mock("@/lib/client-data", () => ({
  useUrlState: (key: string, fallback: string | null) => {
    const [value, set] = useState(key === "list" ? tab : fallback);
    return [value, set];
  },
}));

afterEach(cleanup);

const item = (ref: string, title: string, usd: number): SpendItemRow => ({
  ref,
  title,
  href: `/products/p1?tab=todos&todo=${ref}`,
  product: "Widget",
  client: null,
  sessions: 2,
  usd,
});

const none = { usd: 0, count: 0 };

function week(): SpendScreen {
  return {
    account: { id: "default", name: "Avery" },
    accounts: [{ id: "default", name: "Avery" }],
    scope: null,
    period: "week",
    paid: null,
    guessedUsd: 0,
    window: {
      startsAt: "2026-09-14T21:00:00.000Z",
      resetsAt: "2026-09-21T21:00:00.000Z",
      current: false,
      totalUsd: 80,
      busiestDay: { day: "2026-09-16", usd: 50 },
    },
    prev: null,
    next: null,
    kinds: { todos: { usd: 50, count: 2 }, explorations: { usd: 24, count: 1 }, other: { usd: 6, count: 2 } },
    todoCount: 2,
    days: [],
    products: [],
    todos: [item("AFK-9", "A thing worth doing", 30), item("AFK-10", "Another thing", 20)],
    explorations: [{ ...item("AFK-8", "Shaping the next thing", 24), client: "Acme", product: null }],
    epics: [item("AFK-7", "The thing, in parts", 50)],
    other: [
      { source: "eval", title: "Plugin evals", model: null, blurb: null, at: "2026-09-16T10:00:00.000Z", startedFrom: "AFK-9", product: "Widget", calls: 1, usd: 4 },
      { source: "classifier", title: "Kind", model: "haiku", blurb: "names a todo's kind", at: null, startedFrom: null, product: null, calls: 120, usd: 2 },
    ],
  };
}

describe("where the week went", () => {
  for (const [list, row] of [
    ["todos", "A thing worth doing"],
    ["explorations", "Shaping the next thing"],
    ["other", "Plugin evals"],
    ["epics", "The thing, in parts"],
  ] as const) {
    it(`reads as accessible to axe on ${list}, with its rows (Q8)`, async () => {
      tab = list;
      render(<SpendList screen={week()} />);
      expect(screen.getAllByText(row).length).toBeGreaterThan(0);
      await expectAccessible(document.body, "SpendList");
    });
  }

  it("reads as accessible to axe with nothing under Other (Q8)", async () => {
    tab = "other";
    render(<SpendList screen={{ ...week(), other: [], kinds: { ...week().kinds, other: none } }} />);
    await expectAccessible(document.body, "SpendList");
  });

  // AFK-9790: below lg the phone's rows, whose words wrap; the desk's tracks only from lg, where its text is.
  for (const [list, row] of [
    ["todos", "A thing worth doing"],
    ["other", "Plugin evals"],
  ] as const) {
    it(`draws ${list}'s desk tracks only from lg, and wraps the phone row's title`, () => {
      tab = list;
      render(<SpendList screen={week()} />);
      const text = screen.getAllByText(row)[0].closest("span.text-sm") as HTMLElement;
      const grid = text.closest(".grid") as HTMLElement;
      expect(grid.className).toMatch(/(^| )lg:grid-cols-\[/);
      expect(grid.className).not.toMatch(/(^| )md:/);
      expect(text.className).toContain("lg:truncate");
      expect(text.className).toContain("wrap-anywhere");
      expect(text.className).not.toMatch(/(^| )truncate/);
      expect(grid.querySelector(".font-mono")!.className).toContain("whitespace-nowrap");
    });
  }
});
