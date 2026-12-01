// @vitest-environment jsdom
//
// AFK-3406. afk's size for a todo: a row's chip, a mark a screen reader hears
// as "Size M", and the todo page's pill, a button whose popover says what
// the size is.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { SizeChip, SizePill, sizeSaid } from "./SizeChip";
import { expectAccessible } from "./test-a11y";

afterEach(cleanup);

describe("SizeChip", () => {
  it("says the size as afk's estimate for the schedule, never a budget", () => {
    expect(sizeSaid("XL")).toBe("Size XL: afk's estimate for the schedule, from the todo's text.");
  });

  it("is a mark, not a control, heard as Size M, and reads as accessible to axe", async () => {
    render(<SizeChip size="M" />);
    const chip = screen.getByTitle(sizeSaid("M"));
    expect(chip.textContent).toBe("Size M");
    expect(screen.queryByRole("button")).toBeNull();
    await expectAccessible(document.body, "SizeChip");
  });

  it("draws the pill as a button opening afk's line, accessible to axe open", async () => {
    render(<SizePill size="S" />);
    const pill = screen.getByRole("button", { name: "Size S. What afk's size means" });
    await act(async () => fireEvent.click(pill));
    expect(await screen.findByText(sizeSaid("S"))).toBeTruthy();
    await expectAccessible(document.body, "SizePill open");
  });
});
