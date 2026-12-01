// @vitest-environment jsdom
//
// The bar on a bottom sheet's top edge: decoration, hidden from assistive tech.

import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { SheetGrip } from "./SheetGrip";
import { expectAccessible } from "./test-a11y";

afterEach(() => cleanup());

describe("SheetGrip", () => {
  it("reads as accessible to axe, hidden from assistive tech (Q8)", async () => {
    const { container } = render(<SheetGrip />);
    expect(container.firstElementChild?.getAttribute("aria-hidden")).toBe("true");
    await expectAccessible(document.body, "SheetGrip");
  });
});
