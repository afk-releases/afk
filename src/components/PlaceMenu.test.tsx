// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlaceMenu as PlaceMenuData } from "@/lib/order";
import { Button } from "@/components/ui/button";
import PlaceMenu from "./PlaceMenu";
import { expectAccessible } from "./test-a11y";
import { expectFailureLine, FAILURES } from "./test-failures";

/**
 * Place's menu (AFK-3594, board *Place on a todo's pane*): what it reads
 * when it opens, the four choices, and a press at each.
 */
const MENU: PlaceMenuData = {
  productName: "Dovetail",
  item: { key: "epic:e2", kind: "epic", ref: "DOVE-2", title: "Watched" },
  items: [
    { key: "epic:e1", kind: "epic", ref: "DOVE-1", title: "Docs" },
    { key: "epic:e2", kind: "epic", ref: "DOVE-2", title: "Watched" },
  ],
  milestones: [{ id: "m1", ref: "DOVE-8", title: "The line works" }],
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function open(onPlace = vi.fn(async () => {})) {
  const fetched = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify(MENU)));
  render(<PlaceMenu productId="p1" item="epic:e2" onPlace={onPlace} trigger={<Button>Place</Button>} />);
  fireEvent.click(screen.getByRole("button", { name: "Place" }));
  return { onPlace, fetched };
}

describe("PlaceMenu", () => {
  it("reads what it offers when it opens, names the item a press places, and passes axe", async () => {
    const { fetched } = open();
    expect(await screen.findByText("Place DOVE-2 Watched in Dovetail's Plan")).toBeTruthy();
    expect(String(fetched.mock.calls[0][0])).toBe("/api/products/p1/place?item=epic%3Ae2");
    for (const name of ["At the top", "At the end", "The line works"]) expect(screen.getByRole("menuitem", { name })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: /After an item/ })).toBeTruthy();
    await expectAccessible(document.body, "PlaceMenu");
  });

  it("places at the top, at the end and into a milestone", async () => {
    for (const [name, at] of [
      ["At the top", "top"],
      ["At the end", "end"],
      ["The line works", { milestone: "m1" }],
    ] as const) {
      const { onPlace } = open();
      fireEvent.click(await screen.findByRole("menuitem", { name }));
      await waitFor(() => expect(onPlace).toHaveBeenCalledWith(at));
      cleanup();
      vi.restoreAllMocks();
    }
  });

  it("offers every placed item but itself after an item", async () => {
    const { onPlace } = open();
    fireEvent.click(await screen.findByRole("menuitem", { name: /After an item/ }));
    const after = await screen.findByRole("menuitem", { name: "After DOVE-1 Docs" });
    expect(screen.queryByRole("menuitem", { name: "After DOVE-2 Watched" })).toBeNull();
    fireEvent.click(after);
    await waitFor(() => expect(onPlace).toHaveBeenCalledWith({ after: "epic:e1" }));
  });
});

describe("PlaceMenu whose read fails (AFK-8509)", () => {
  it.each(FAILURES)("fed $name, says why in the milestones' place and the Plan's, and reads again at the next open", async ({ reply, words }) => {
    let failing = true;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => (failing ? reply() : new Response(JSON.stringify(MENU))));
    render(<PlaceMenu productId="p1" item="epic:e2" onPlace={vi.fn(async () => {})} trigger={<Button>Place</Button>} />);
    fireEvent.click(screen.getByRole("button", { name: "Place" }));
    expectFailureLine(await screen.findByText(`The milestones couldn't be read. ${words}`));
    fireEvent.click(await screen.findByRole("menuitem", { name: /After an item/ }));
    expectFailureLine(await screen.findByText(`The Plan couldn't be read. ${words}`));
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    failing = false;
    fireEvent.click(screen.getByRole("button", { name: "Place" }));
    expect(await screen.findByRole("menuitem", { name: /The line works/ })).toBeTruthy();
    expect(screen.queryByText(/couldn't be read/)).toBeNull();
  });
});
