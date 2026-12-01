// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { BY_SESSION, UNOWNED } from "@/lib/todo-people";
import { expectAccessible } from "./test-a11y";
import TodoFilter, { NO_EPIC, type KindFilter, type PeopleFilter } from "./TodoFilter";

afterEach(() => cleanup());

const kindCounts: Record<KindFilter, number> = { feature: 4, defect: 2, debt: 1, proof: 0, research: 0, none: 1 };

const people: PeopleFilter = {
  by: ["u1"],
  owners: [UNOWNED],
  byCounts: { u1: 3, u2: 1, [BY_SESSION]: 4 },
  ownerCounts: { u1: 2, [UNOWNED]: 5 },
  names: { u1: "Fixture User", u2: "Acme Admin" },
  youId: "u1",
  onBy: () => {},
  onOwners: () => {},
};

describe("TodoFilter", () => {
  it("reads as accessible to axe, open with its epic, kind and people rows (Q8)", async () => {
    render(
      <TodoFilter
        kinds={["defect"]}
        kindCounts={kindCounts}
        onKinds={() => {}}
        people={people}
        epics={{
          offered: [{ ref: "FIX-7", label: "Fixture", colour: "blue", title: "Fixture epic" }],
          wanted: [NO_EPIC],
          counts: { "FIX-7": 3, [NO_EPIC]: 5 },
          onChange: () => {},
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Filter/ }));
    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Not in an epic/ })).toBeTruthy();
    expect(screen.getByText("Clear all")).toBeTruthy();
    await expectAccessible(document.body, "TodoFilter open");
  });
});
