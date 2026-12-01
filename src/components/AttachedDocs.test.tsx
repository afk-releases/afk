// @vitest-environment jsdom
//
// AFK-2804: a todo's attached documents, one expanded in place, held to axe
// at landing (Q8).

import { useState } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AttachedDocs from "./AttachedDocs";
import { expectAccessible } from "./test-a11y";
import { aMinuteOn, expectFailureLine, FAILURES } from "./test-failures";

let open: string | null = null;

vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useUrlState: (_key: string, fallback: string | null) => useState(open ?? fallback),
}));

vi.mock("next/navigation", () => ({ usePathname: () => "/products/p1" }));

const DOCS = [
  { id: "d1", title: "The plan" },
  { id: "d2", title: "What we decided" },
];

beforeEach(() => {
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ doc: { content: "# The plan\n\nShip the **pill** first, then the pane." } }) })),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  open = null;
});

describe("attached documents", () => {
  it("reads as accessible to axe, all closed (Q8)", async () => {
    render(<AttachedDocs docs={DOCS} />);
    expect(screen.getByText("What we decided")).toBeTruthy();
    await expectAccessible(document.body, "AttachedDocs");
  });

  it("reads as accessible to axe with one expanded (Q8)", async () => {
    open = "d1";
    render(<AttachedDocs docs={DOCS} />);
    expect(await screen.findByText("pill")).toBeTruthy();
    await expectAccessible(document.body, "AttachedDocs");
  });
});

describe("an attached document whose read fails (AFK-8509)", () => {
  const CONTENT = { doc: { content: "# The plan\n\nShip the **pill** first." } };

  it.each(FAILURES)("fed $name, says why rather than guessing it was deleted, and draws it once a read answers", async ({ reply, words }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let failing = true;
    vi.stubGlobal("fetch", vi.fn(async () => (failing ? reply() : Response.json(CONTENT))));
    open = "d1";
    render(<AttachedDocs docs={DOCS} />);
    expectFailureLine(await screen.findByText(`This document couldn't be read. ${words}`));
    expect(screen.queryByText(/may have been deleted/)).toBeNull();
    failing = false;
    await aMinuteOn();
    expect(await screen.findByText("pill")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it.each([404, 403])("reads a %i as Docs does a document that is gone", async (status) => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "not found" }, { status })));
    open = "d1";
    render(<AttachedDocs docs={DOCS} />);
    expect(await screen.findByText("That document is gone, or isn't one you can read.")).toBeTruthy();
  });
});
