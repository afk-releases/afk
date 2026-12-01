// @vitest-environment jsdom
//
// A page header's lead hides whole on a clipped line below `lg` (AFK-9279),
// and a lead that is a link is inert while it does (AFK-9314).

import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import LeadBox from "./LeadBox";
import { expectAccessible } from "./test-a11y";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const rect = (top: number, bottom: number) =>
  ({ top, bottom, left: 0, right: 0, width: 0, height: bottom - top, x: 0, y: top, toJSON() {} }) as DOMRect;

describe("LeadBox", () => {
  // jsdom draws no layout, so the lines are put where a browser put them: the
  // title on the line that shows, 28px high, and the lead beside it or below.
  it("makes a lead on the clipped line inert, and gives it back once it fits", async () => {
    let leadTop = 40;
    const observers: (() => void)[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: () => void) {
          observers.push(cb);
        }
        observe() {}
        disconnect() {}
      },
    );
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return this.tagName === "H1" ? rect(0, 28) : rect(leadTop, leadTop + 16);
    });
    render(
      <header>
        <LeadBox lead={<a href="/todos/AFK-10000">AFK-10000</a>}>
          <h1>A session</h1>
        </LeadBox>
      </header>,
    );
    const lead = screen.getByText("AFK-10000").parentElement!;
    expect(lead.hasAttribute("inert")).toBe(true);
    leadTop = 6;
    act(() => observers.forEach((o) => o()));
    expect(lead.hasAttribute("inert")).toBe(false);
    expect(screen.getByRole("link", { name: "AFK-10000" })).toBeTruthy();
    await expectAccessible(document.body, "LeadBox");
  });
});
