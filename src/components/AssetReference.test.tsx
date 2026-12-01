// @vitest-environment jsdom
//
// AFK-2804, Q8. An asset reference reads as accessible to axe as each thing
// it draws: an image with its preview open, a file's download chip, and a
// file that is not there. An image opens the viewer outside the transcript
// (AFK-4966), whose clicks never open a click-to-edit body's editor.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AssetRef } from "@/lib/assets";
import { expectAccessible } from "./test-a11y";
import AssetReference from "./AssetReference";
import { clickEditsBody } from "./Markdown";
import { aMinuteOn, expectFailureLine, FAILURES } from "./test-failures";

/** The ids whose read fails, and how, where a test says (AFK-8509). */
const failing = new Map<string, () => Promise<Response>>();

const ASSETS: Record<string, AssetRef> = {
  "img-1": { id: "img-1", name: "fixture-screen.png", mediaType: "image/png", size: 48_213 },
  "pdf-1": { id: "pdf-1", name: "Acme plan.pdf", mediaType: "application/pdf", size: 1_204_000 },
};

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const id = decodeURIComponent(url.split("/")[3]);
      const fail = failing.get(id);
      if (fail) return fail();
      return ASSETS[id] ? Response.json(ASSETS[id]) : new Response("", { status: 404 });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  failing.clear();
});

describe("an asset reference", () => {
  it("reads as accessible to axe as a file chip and a missing file (Q8)", async () => {
    render(
      <p>
        <AssetReference id="pdf-1" /> <AssetReference id="gone-1" label="old-notes.txt" />
      </p>,
    );
    expect(await screen.findByTitle("Acme plan.pdf — download")).toBeTruthy();
    expect(await screen.findByText("old-notes.txt — file not found")).toBeTruthy();
    await expectAccessible(document.body, "AssetReference");
  });

  it("reads as accessible to axe as an image with its viewer open (Q8, AFK-4966)", async () => {
    render(<AssetReference id="img-1" label="The fixture screen" />);
    fireEvent.click(await screen.findByAltText("The fixture screen"));
    expect(await screen.findByRole("dialog", { name: "The fixture screen" })).toBeTruthy();
    expect(screen.getAllByAltText("The fixture screen")).toHaveLength(2);
    await expectAccessible(document.body, "AssetReference viewer open");
  });

  it("is a button named by its alt that says it opens a dialog, so the keys reach it (AFK-5021)", async () => {
    render(<AssetReference id="img-1" label="The fixture screen" />);
    const open = await screen.findByRole("button", { name: "The fixture screen" });
    expect(open.tagName).toBe("BUTTON");
    expect(open.getAttribute("type")).toBe("button");
    expect(open.getAttribute("aria-haspopup")).toBe("dialog");
    expect(open.hasAttribute("data-asset")).toBe(true);
    fireEvent.click(open);
    expect(await screen.findByRole("dialog", { name: "The fixture screen" })).toBeTruthy();
  });

  it("opens the viewer, whose clicks leave a click-to-edit body alone (AFK-4966, AFK-238)", async () => {
    const edits = vi.fn();
    render(
      <div onClick={(e) => clickEditsBody(e) && edits()}>
        <AssetReference id="img-1" label="The fixture screen" />
      </div>,
    );
    fireEvent.click(await screen.findByAltText("The fixture screen"));
    const dialog = await screen.findByRole("dialog", { name: "The fixture screen" });
    const pictures = screen.getAllByAltText("The fixture screen");
    fireEvent.click(pictures[pictures.length - 1]);
    fireEvent.click(dialog);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(edits).not.toHaveBeenCalled();
  });
});

describe("an asset reference whose read fails (AFK-8509)", () => {
  it.each(FAILURES.map((f, i) => ({ ...f, id: `blip-${i}` })))("fed $name, says why where the file goes, and draws it once a read answers", async ({ reply, words, id }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    ASSETS[id] = { id, name: "fixture-notes.pdf", mediaType: "application/pdf", size: 2_048 };
    failing.set(id, reply);
    render(
      <p>
        See <AssetReference id={id} label="here" />.
      </p>,
    );
    const line = await screen.findByText(`This file couldn't be read. ${words}`);
    expectFailureLine(line);
    // A click on it opens no editor underneath.
    expect(line.closest("[data-asset]")).not.toBeNull();
    expect(screen.queryByText(/file not found/)).toBeNull();
    failing.clear();
    await aMinuteOn();
    expect(await screen.findByTitle("fixture-notes.pdf — download")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
  });
});
