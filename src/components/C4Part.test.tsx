// @vitest-environment jsdom
//
// AFK-14989. The Parts panel and a phone's rows of the parts, each read as
// accessible, chosen and listing; and how they find a part and size the panel.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { PartRows, PartsPanel, findParts, panelWidth } from "./C4Part";
import { expectAccessible } from "./test-a11y";

afterEach(cleanup);

const PARTS = {
  web: { name: "Server", kind: "Container: Next.js", where: "Shop", described: "The back office", evidence: "`image:app/Dockerfile`", calls: ["Postgres, reads and writes"], calledBy: [] },
  db: { name: "Postgres", kind: "Container: Postgres database", calls: [], calledBy: ["Server, reads and writes"] },
};

describe("the Parts panel", () => {
  it("is 360px, or 45% of a frame where that is less", () => {
    expect(panelWidth(1152)).toBe(360);
    expect(panelWidth(736)).toBe(331);
  });

  it("finds a part by its name or its kind, ignoring case, and every part while nothing is searched", () => {
    expect(findParts(PARTS, "").map(([a]) => a)).toEqual(["web", "db"]);
    expect(findParts(PARTS, "  SERVER ").map(([a]) => a)).toEqual(["web"]);
    expect(findParts(PARTS, "database").map(([a]) => a)).toEqual(["db"]);
    expect(findParts(PARTS, "kitchen")).toEqual([]);
  });

  it("reads as accessible with a part chosen and listing every part", async () => {
    const { unmount } = render(<PartsPanel parts={PARTS} chosen="db" width={360} onChoose={() => {}} onClose={() => {}} onRow={() => {}} />);
    expect(screen.getByRole("heading", { name: "Its lines · 0 out, 1 in" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "It calls" })).toBeNull();
    await expectAccessible(document.body, "C4Part chosen");
    unmount();
    render(<PartsPanel parts={PARTS} chosen={null} width={360} onChoose={() => {}} onClose={() => {}} />);
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    await expectAccessible(document.body, "C4Part");
  });
});

describe("a phone's rows of the parts", () => {
  it("reads as accessible, with Find a part opening its search field", async () => {
    render(<PartRows parts={PARTS} onChoose={() => {}} />);
    const find = screen.getByRole("button", { name: "Find a part" });
    expect(find.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(find);
    expect(screen.getByRole("searchbox", { name: "Find a part" })).toBeTruthy();
    await expectAccessible(document.body, "C4Part rows");
  });
});
