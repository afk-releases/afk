// @vitest-environment jsdom
//
// AFK-4966. The image viewer outside the transcript: fitted to the screen,
// real size on a click or its control, closed by Esc, its close control or a
// click round the picture, and an Esc that stops at it. Axe reads it (Q8).

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ImageViewer } from "./ImageViewer";
import { expectAccessible } from "./test-a11y";

const ALT = "The still: the order form, empty, at a desk";

function Opener({ onClose = () => {} }: { onClose?: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        open
      </button>
      <ImageViewer
        src="/still.png"
        alt={ALT}
        open={open}
        onClose={() => {
          onClose();
          setOpen(false);
        }}
      />
    </>
  );
}

let natural = 1440;
beforeEach(() => {
  natural = 1440;
  // jsdom lays nothing out: the box is 0 wide, so a picture with any width is shrunk to fit it.
  vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockImplementation(() => natural);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function openIt() {
  fireEvent.click(screen.getByRole("button", { name: "open" }));
  const dialog = await screen.findByRole("dialog", { name: ALT });
  fireEvent.load(screen.getByAltText(ALT));
  return dialog;
}

describe("the image viewer", () => {
  it("opens fitted, named by the picture's description, and reads as accessible", async () => {
    render(<Opener />);
    await openIt();
    const img = screen.getByAltText(ALT);
    expect(img.className).toContain("max-w-full");
    expect(img.className).toContain("cursor-zoom-in");
    await expectAccessible(document.body, "ImageViewer");
  });

  it("switches to real size and back, by a click on the picture or its control", async () => {
    render(<Opener />);
    await openIt();
    const img = screen.getByAltText(ALT);
    fireEvent.click(img);
    expect(img.className).toContain("max-w-none");
    expect(img.className).toContain("cursor-zoom-out");
    fireEvent.click(screen.getByRole("button", { name: "Fit the screen" }));
    expect(img.className).toContain("max-w-full");
    fireEvent.click(screen.getByRole("button", { name: "Real size" }));
    expect(img.className).toContain("max-w-none");
    fireEvent.click(img);
    expect(img.className).toContain("max-w-full");
  });

  it("offers no real size where the picture already fits", async () => {
    natural = 0;
    render(<Opener />);
    await openIt();
    expect(screen.queryByRole("button", { name: "Real size" })).toBeNull();
    expect(screen.getByAltText(ALT).className).not.toContain("cursor-zoom");
  });

  it("closes on a click round the picture and on its close control, but not on the picture", async () => {
    const onClose = vi.fn();
    render(<Opener onClose={onClose} />);
    await openIt();
    fireEvent.click(screen.getByAltText(ALT));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByAltText(ALT).parentElement!);
    expect(onClose).toHaveBeenCalledTimes(1);
    await openIt();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("closes on Esc, which reaches no listener on the page underneath", async () => {
    const onClose = vi.fn();
    const underneath = vi.fn();
    document.addEventListener("keydown", underneath);
    render(<Opener onClose={onClose} />);
    await openIt();
    act(() => {
      screen.getByAltText(ALT).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(underneath).not.toHaveBeenCalled();
    document.removeEventListener("keydown", underneath);
  });

  it("gives the box focus once the picture is in and the box scrolls", async () => {
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(() => 2000);
    render(<Opener />);
    await openIt();
    const region = screen.getByRole("region", { name: ALT });
    await vi.waitFor(() => expect(document.activeElement).toBe(region));
  });

  it("puts focus back on what opened it", async () => {
    render(<Opener />);
    const opener = screen.getByRole("button", { name: "open" });
    opener.focus();
    await openIt();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await vi.waitFor(() => expect(document.activeElement).toBe(opener));
  });
});
