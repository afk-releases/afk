// @vitest-environment jsdom
//
// Q8. A button meets the floor whatever its label (AFK-2442): each text size
// is 44pt wide at least below lg, as a clip's "1×" needs, and none from lg up.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Button } from "./button";
import { expectAccessible } from "../test-a11y";

afterEach(cleanup);

describe("Button", () => {
  it.each(["default", "xs", "sm", "lg"] as const)("holds a two-character label at least 44 wide below lg (%s)", async (size) => {
    render(<Button size={size}>1×</Button>);
    const b = screen.getByRole("button", { name: "1×" });
    expect(b.className).toContain("min-w-11");
    expect(b.className).toContain("lg:min-w-0");
    expect(b.className).toContain("h-11");
    expect(b.className).toContain("justify-center");
    await expectAccessible(document.body, `button ${size}`);
  });

  // A press locked while its write is out keeps focus (focusableWhenDisabled), so base UI draws it
  // aria-disabled with no native disabled: it dims and drops the pointer on that as on :disabled
  // (AFK-14963).
  it("dims a locked press and drops its pointer as it does a disabled one, keeping its focus", () => {
    render(<Button disabled focusableWhenDisabled>Send</Button>);
    const b = screen.getByRole("button", { name: "Send" });
    expect(b.getAttribute("aria-disabled")).toBe("true");
    expect(b.hasAttribute("disabled")).toBe(false);
    for (const c of ["disabled:pointer-events-none", "disabled:opacity-50", "aria-disabled:pointer-events-none", "aria-disabled:opacity-50"]) {
      expect(b.className.split(" ")).toContain(c);
    }
    b.focus();
    expect(document.activeElement).toBe(b);
  });
});
