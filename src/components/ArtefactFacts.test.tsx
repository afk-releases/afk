// @vitest-environment jsdom
//
// AFK-14485. An artefact's Drawn from row: each source on a line, linked, a
// changed one marked in the warning colour with a triangle and both versions,
// a deleted one by its last title, and nothing where it names none.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ArtefactSource, DocWithWriter } from "@/lib/domain/documents";
import { expectAccessible } from "./test-a11y";
import ArtefactFacts from "./ArtefactFacts";

afterEach(cleanup);

const source = (id: string, title: string, version: number, now: number | null, over: Partial<ArtefactSource> = {}): ArtefactSource => ({
  id,
  title,
  version,
  now,
  productId: "p1",
  clientId: null,
  ...over,
});

const artefact = (sources: ArtefactSource[] | undefined, artefact = true): DocWithWriter => ({
  id: "a1",
  productId: "p1",
  clientId: null,
  todoId: null,
  sessionId: null,
  roleJob: null,
  creatorSessionId: null,
  record: false,
  plan: false,
  artefact,
  title: "High-level design: checkout",
  description: "",
  folder: "",
  createdAt: "2026-10-01T08:00:00.000Z",
  updatedAt: "2026-10-20T08:00:00.000Z",
  acceptedAt: null,
  content: "",
  writtenBy: null,
  sources,
});

describe("Drawn from", () => {
  it("lists each source on a line, linked, and marks a changed one with both versions", async () => {
    const open = vi.fn();
    render(
      <ArtefactFacts
        doc={artefact([source("d1", "Order events", 12, 14), source("d2", "Notification providers", 3, 3), source("c1", "Terms", 1, 1, { productId: null, clientId: "c1" })])}
        onNavigateDoc={open}
      />,
    );
    const row = screen.getByText("Drawn from").closest("div")!;
    const lines = [...row.querySelectorAll("li")].map((li) => li.textContent);
    expect(lines).toEqual([
      "Order events Changed since: this version drew on version 12, and it is at version 14 now.",
      "Notification providers",
      "Terms",
    ]);
    const changed = screen.getByText(/Changed since/);
    expect(changed.className).toContain("text-warning");
    expect(changed.querySelector("svg")).not.toBeNull();
    fireEvent.click(screen.getByRole("link", { name: "Order events" }));
    expect(open).toHaveBeenCalledWith("d1");
    expect(screen.getByRole("link", { name: "Terms" }).getAttribute("href")).toBe("/docs/c1");
    expect(row.closest("dl")!.className).toContain("print:hidden");
    await expectAccessible(document.body, "ArtefactFacts");
  });

  it("names a deleted source by its last title, unlinked, and a hidden one without its name", () => {
    render(<ArtefactFacts doc={artefact([source("d1", "Providers", 2, null), source("", "", 1, 1, { productId: null, clientId: "c1", hidden: true })])} />);
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getByText("Providers").closest("li")!.textContent).toBe("Providers Deleted since this version drew on version 2.");
    expect(screen.getByText("A document of the client’s you can’t open")).toBeTruthy();
  });

  it("draws nothing for an artefact that names none, or a document that is no artefact", () => {
    expect(render(<ArtefactFacts doc={artefact(undefined)} />).container.innerHTML).toBe("");
    expect(render(<ArtefactFacts doc={artefact([])} />).container.innerHTML).toBe("");
    expect(render(<ArtefactFacts doc={artefact([source("d1", "Order events", 1, 2)], false)} />).container.innerHTML).toBe("");
  });
});
