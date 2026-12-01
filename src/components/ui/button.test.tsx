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
});
