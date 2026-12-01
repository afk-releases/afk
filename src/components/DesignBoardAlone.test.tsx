// @vitest-environment jsdom
//
// AFK-2052, Q8. One board of a design at real size, with its notes and its
// frame loading from the design origin, reads as accessible to axe. axe
// doesn't go into the frame: the board is the design's own, read by the
// check after each install.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesignPageData } from "@/lib/design-page";
import type { Board } from "@/lib/designs";
import DesignBoardAlone from "./DesignBoardAlone";
import { expectAccessible } from "./test-a11y";

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ back: vi.fn(), push: vi.fn() }),
  usePathname: () => "/designs/d1/boards/desk.html",
}));
// The header carries the sidebar toggle, the gauge and the terminal button,
// each wanting the app's providers; it draws the title and meta it is given.
vi.mock("./PageHeader", () => ({
  default: ({ title, meta }: { title: string; meta?: React.ReactNode }) => (
    <header>
      <h1>{title}</h1>
      {meta}
    </header>
  ),
}));

afterEach(cleanup);

const desk: Board = { file: "desk.html", title: "Desk", frame: "desk", w: 1280, h: 800 };

const data: DesignPageData = {
  id: "d1",
  title: "Fixture planner",
  version: 2,
  latest: 2,
  versions: [
    { version: 2, note: "Tighter rows", createdAt: "2026-10-13T00:00:00.000Z" },
    { version: 1, note: "First draw", createdAt: "2026-10-12T00:00:00.000Z" },
  ],
  note: "Tighter rows",
  manifest: {
    title: "Fixture planner",
    boards: [desk, { file: "screens/phone.html", title: "Phone", frame: "phone", w: 390, h: 844 }],
    notes: [{ text: "On the whole design" }, { board: "desk.html", text: "The desk board's rows are 32px." }],
  },
  base: "https://designs.example/d/TOKEN/",
  parent: { href: "/todos/FIX-1", label: "FIX-1" },
  owner: { label: "Draw it", ref: "FIX-1", href: "/todos/FIX-1" },
  drawnBy: { title: "Do FIX-1", href: "/sessions/s1" },
  scope: { kind: "product", id: "p1", slug: "fixture-shop", name: "Fixture shop", clientId: "c1", clientName: "Fixture client" },
  pdf: null,
};

describe("a design's board alone", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    render(<DesignBoardAlone data={data} board={desk} />);
    expect(screen.getByText("The desk board's rows are 32px.")).toBeTruthy();
    expect(screen.getByTitle("Desk").tagName).toBe("IFRAME");
    await expectAccessible(document.body, "DesignBoardAlone");
  });
});
