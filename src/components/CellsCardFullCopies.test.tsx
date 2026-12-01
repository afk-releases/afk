// @vitest-environment jsdom
//
// AFK-3161. The Cells card's line for each live full copy of afk: its todo,
// whether its Do or its Verify holds it, how far it has got, its age and
// about what it has cost so far, written rather than drawn (AFK-3141's plan,
// decision 13), and accessible to axe. With none live, nothing is added.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FullCopyLine } from "@/lib/environments/full-copy-lines";
import { expectAccessible } from "./test-a11y";

const data: { hub: boolean; chart: null; cells: never[]; fullCopies?: FullCopyLine[] } = { hub: true, chart: null, cells: [] };

vi.mock("@/lib/client-data", () => ({
  useDetail: () => ({ data, refresh: () => {} }),
  mutate: async () => ({ ok: true, status: 200, data: {} }),
}));
vi.mock("./StatusProvider", () => ({ useStatusRefresh: () => () => {} }));
vi.mock("./RefText", () => ({ default: ({ text }: { text: string }) => <a href={`/todos/${text}`}>{text}</a> }));

const { default: CellsCard } = await import("./CellsCard");

afterEach(cleanup);

describe("the Cells card's full copies (AFK-3161)", () => {
  it("lists each live one with its todo, holder, state, age and cost so far", async () => {
    data.fullCopies = [
      { ref: "AFK-3161", holder: "Do", state: "ready", hours: 2.5, cost: 0.65 },
      { ref: "AFK-3163", holder: "Verify", state: "installing", hours: 0.25, cost: 0.07 },
      { ref: "AFK-3164", holder: "Do", state: "queued", hours: null, cost: 0 },
    ];
    const { container } = render(<CellsCard />);
    expect(screen.getByRole("heading", { name: "Full copies · 3" })).toBeTruthy();
    const items = screen.getAllByRole("listitem").map((li) => li.textContent);
    expect(items).toEqual([
      "AFK-3161 · its Do · ready · 2.5 h · about £0.65 so far",
      "AFK-3163 · its Verify · installing · 15 min · about £0.07 so far",
      "AFK-3164 · its Do · waiting for room",
    ]);
    await expectAccessible(container, "CellsCard full-copies");
  });

  it("adds nothing while none is live", () => {
    data.fullCopies = [];
    render(<CellsCard />);
    expect(screen.queryByText(/Full copies/)).toBeNull();
  });
});
