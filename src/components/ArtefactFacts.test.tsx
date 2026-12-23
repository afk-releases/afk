// @vitest-environment jsdom
//
// AFK-14485. An artefact's Drawn from row: each source on a line, linked, a
// changed one marked in the warning colour with a triangle and both versions,
// a deleted one by its last title, and no row where it names none.
// AFK-14486. Its Review row, on every artefact.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ArtefactSource, DocWithWriter } from "@/lib/domain/documents";
import type { ArtefactReviewView } from "./ArtefactReviewDialog";
import { expectAccessible } from "./test-a11y";

const view: ArtefactReviewView = {
  version: 4,
  fences: [],
  shares: [],
  review: {
    version: 4,
    how: "link",
    at: "2026-12-18T09:40:00.000Z",
    share: { id: "s1", version: 4, purpose: "link", url: "https://designs.example/r/t", expiresAt: "2099-01-17T09:40:00.000Z", revokedAt: null, createdAt: "2026-12-18T09:40:00.000Z", createdBy: null },
  },
};
vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDetail: () => ({ data: view, failure: null, missing: false, refresh: async () => {} }),
}));

const { default: ArtefactFacts } = await import("./ArtefactFacts");

// The Review row words a day in the reader's zone: these fixtures read in London's, UTC in December.
let zone: string | undefined;
beforeAll(() => {
  zone = process.env.TZ;
  process.env.TZ = "Europe/London";
});
afterAll(() => {
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
});

afterEach(cleanup);

const source = (s: Pick<ArtefactSource, "id" | "title" | "version" | "now"> & Partial<ArtefactSource>): ArtefactSource => ({ productId: "p1", clientId: null, ...s });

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
    let opened = "";
    render(
      <ArtefactFacts
        doc={artefact([
          source({ id: "d1", title: "Order events", version: 12, now: 14 }),
          source({ id: "d2", title: "Notification providers", version: 3, now: 3 }),
          source({ id: "c1", title: "Terms", version: 1, now: 1, productId: null, clientId: "c1" }),
        ])}
        onNavigateDoc={(id) => (opened = id)}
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
    const link = screen.getByRole("link", { name: "Order events" });
    // Opened in this view, not by following the link's own href.
    expect(fireEvent.click(link)).toBe(false);
    expect(opened).toBe("d1");
    expect(screen.getByRole("link", { name: "Terms" }).getAttribute("href")).toBe("/docs/c1");
    expect(row.closest("dl")!.className).toContain("print:hidden");
    await expectAccessible(document.body, "ArtefactFacts");
  });

  it("names a deleted source by its last title, unlinked, and a hidden one without its name", () => {
    const deleted = source({ id: "d1", title: "Providers", version: 2, now: null });
    const hidden = source({ id: "", title: "", version: 1, now: 1, productId: null, clientId: "c1", hidden: true });
    render(<ArtefactFacts doc={artefact([deleted, hidden])} />);
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getByText("Providers").closest("li")!.textContent).toBe("Providers Deleted since this version drew on version 2.");
    // The same triangle as a changed source, so it reads without colour too (AFK-14973).
    const deletedWords = screen.getByText(/Deleted since/);
    expect(deletedWords.className).toContain("text-warning");
    expect(deletedWords.querySelector("svg.lucide-triangle-alert")).not.toBeNull();
    expect(screen.getByText("A document of the client’s you can’t open")).toBeTruthy();
  });

  it("leaves Drawn from out for an artefact that names none, and draws nothing for a document that is no artefact", () => {
    for (const sources of [undefined, []]) {
      const { container } = render(<ArtefactFacts doc={artefact(sources)} />);
      expect([...container.querySelectorAll("dt")].map((dt) => dt.textContent)).toEqual(["Review", "Confluence"]);
      cleanup();
    }
    expect(render(<ArtefactFacts doc={artefact([source({ id: "d1", title: "Order events", version: 1, now: 2 })], false)} />).container.innerHTML).toBe("");
  });
});

describe("Review (AFK-14486)", () => {
  it("comes first, saying which version was sent, when, and until when its link opens", () => {
    const { container } = render(<ArtefactFacts doc={artefact([source({ id: "d1", title: "Order events", version: 1, now: 1 })])} />);
    expect([...container.querySelectorAll("dt")].map((dt) => dt.textContent)).toEqual(["Review", "Confluence", "Drawn from"]);
    expect(container.querySelector("dd")?.textContent).toMatch(/^Version 4, sent on 18 Dec 2026\. The link is open until 17 Jan 2099\./);
  });
});
