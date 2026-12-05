// @vitest-environment jsdom
//
// AFK-13161. Base UI's Dialog hides the page beneath from a screen reader but
// leaves it focusable, so Tab past the popup's last control reached it. The
// primitive makes everything beside the popup's portal inert while the popup
// is mounted, counted per element so dialogs that overlap give the page back
// only once the last one goes.

import { createRef, useState, type ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Dialog, DialogContent, DialogTitle } from "./dialog";
import { Sheet, SheetContent, SheetTitle } from "./sheet";

afterEach(() => cleanup());

/** Waits for Base UI to mount the dialog, which is when its popup ref holds the page. */
const opened = (name?: string) => screen.findByRole("dialog", name ? { name } : {});
/** Waits for Base UI to unmount the dialog after its exit, which is when the ref lets go. */
const gone = (name?: string) => waitFor(() => expect(screen.queryByRole("dialog", name ? { name } : {})).toBeNull());

const portalOf = (el: HTMLElement) => el.closest<HTMLElement>("[data-base-ui-portal]")!;

function Page({ children }: { children?: ReactNode }) {
  return (
    <main>
      <button type="button">Behind</button>
      {children}
    </main>
  );
}

describe("DialogContent", () => {
  it("makes the page beneath inert while it is open, but not its own backdrop, and gives the page back on leaving", async () => {
    const { container } = render(
      <Page>
        <Dialog defaultOpen>
          <DialogContent>
            <DialogTitle>Share</DialogTitle>
            <button type="button">Copy link</button>
          </DialogContent>
        </Dialog>
      </Page>,
    );
    await opened();
    const popup = screen.getByRole("dialog");
    const portal = portalOf(popup);
    expect((container as HTMLElement).inert).toBe(true);
    expect(portal.inert).toBeFalsy();
    expect(popup.inert).toBeFalsy();
    const backdrop = portal.querySelector<HTMLElement>('[data-slot="dialog-overlay"]')!;
    expect(backdrop.inert).toBeFalsy();

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await gone();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect((container as HTMLElement).inert).toBeFalsy();
  });

  it("closes on a press on its backdrop", async () => {
    render(
      <Dialog defaultOpen>
        <DialogContent>
          <DialogTitle>Share</DialogTitle>
        </DialogContent>
      </Dialog>,
    );
    await opened();
    const backdrop = portalOf(screen.getByRole("dialog")).querySelector<HTMLElement>('[data-slot="dialog-overlay"]')!;
    fireEvent.pointerDown(backdrop);
    fireEvent.mouseDown(backdrop);
    fireEvent.pointerUp(backdrop);
    fireEvent.click(backdrop);
    await gone();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("hands the popup to the caller's ref as well", async () => {
    const ref = createRef<HTMLDivElement>();
    render(
      <Dialog defaultOpen>
        <DialogContent ref={ref}>
          <DialogTitle>Share</DialogTitle>
        </DialogContent>
      </Dialog>,
    );
    await opened();
    expect(ref.current).toBe(screen.getByRole("dialog"));
  });

  it("keeps the page inert while a sheet closing and a dialog opening overlap, as New client in the Switcher does", async () => {
    function Switcher() {
      const [sheet, setSheet] = useState(true);
      const [creating, setCreating] = useState(false);
      return (
        <Page>
          <Sheet open={sheet} onOpenChange={setSheet}>
            <SheetContent side="bottom">
              <SheetTitle>Switch</SheetTitle>
              <button type="button" onClick={() => { setSheet(false); setCreating(true); }}>New client</button>
            </SheetContent>
          </Sheet>
          <Dialog open={creating} onOpenChange={setCreating}>
            <DialogContent>
              <DialogTitle>New client</DialogTitle>
            </DialogContent>
          </Dialog>
        </Page>
      );
    }
    const { container } = render(<Switcher />);
    await opened("Switch");
    expect((container as HTMLElement).inert).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "New client" }));
    await opened("New client"); await gone("Switch");
    expect(screen.getByRole("dialog", { name: "New client" })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "Switch" })).toBeNull();
    expect((container as HTMLElement).inert).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await gone();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect((container as HTMLElement).inert).toBeFalsy();
  });

  it("gives the page back only once the last of two dialogs open at once has gone", async () => {
    function Two() {
      const [first, setFirst] = useState(true);
      const [second, setSecond] = useState(false);
      return (
        <Page>
          <Dialog open={first} onOpenChange={setFirst}>
            <DialogContent showCloseButton={false}>
              <DialogTitle>First</DialogTitle>
              <button type="button" onClick={() => setSecond(true)}>Open second</button>
            </DialogContent>
          </Dialog>
          <Dialog open={second} onOpenChange={setSecond}>
            <DialogContent showCloseButton={false}>
              <DialogTitle>Second</DialogTitle>
              <button type="button" onClick={() => setFirst(false)}>Close first</button>
              <button type="button" onClick={() => setSecond(false)}>Close second</button>
            </DialogContent>
          </Dialog>
        </Page>
      );
    }
    const { container } = render(<Two />);
    await opened("First");
    fireEvent.click(screen.getByRole("button", { name: "Open second" }));
    await opened("Second");
    fireEvent.click(screen.getByRole("button", { name: "Close first" }));
    await gone("First");
    expect(screen.queryByRole("dialog", { name: "First" })).toBeNull();
    expect((container as HTMLElement).inert).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Close second" }));
    await gone();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect((container as HTMLElement).inert).toBeFalsy();
  });

  it("leaves what other code made inert as it was", async () => {
    const aside = document.createElement("aside");
    aside.inert = true;
    document.body.append(aside);
    try {
      function Toggle() {
        const [open, setOpen] = useState(true);
        return (
          <Dialog open={open} onOpenChange={setOpen}>
            <DialogContent>
              <DialogTitle>Share</DialogTitle>
            </DialogContent>
          </Dialog>
        );
      }
      render(<Toggle />);
      await opened();
      expect(aside.inert).toBe(true);
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      await gone();
      expect(aside.inert).toBe(true);
    } finally {
      aside.remove();
    }
  });
});

describe("SheetContent", () => {
  it("makes the page beneath inert while it is open, and gives it back on leaving", async () => {
    const { container } = render(
      <Page>
        <Sheet defaultOpen>
          <SheetContent side="bottom">
            <SheetTitle>Switch</SheetTitle>
          </SheetContent>
        </Sheet>
      </Page>,
    );
    await opened();
    const popup = screen.getByRole("dialog");
    expect((container as HTMLElement).inert).toBe(true);
    expect(portalOf(popup).inert).toBeFalsy();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await gone();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect((container as HTMLElement).inert).toBeFalsy();
  });
});
