// @vitest-environment jsdom
//
// The tooltip primitive, shown on its trigger's focus, reads as accessible
// to axe (Q8).

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./tooltip";
import { expectAccessible } from "../test-a11y";

afterEach(cleanup);

describe("the tooltip", () => {
  it("reads as accessible to axe, shown (Q8)", async () => {
    render(
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger>Fixture</TooltipTrigger>
          <TooltipContent>Fixture product, on Acme</TooltipContent>
        </Tooltip>
      </TooltipProvider>,
    );
    fireEvent.focus(screen.getByRole("button", { name: "Fixture" }));
    expect((await screen.findByText("Fixture product, on Acme")).closest("[data-open]")).toBeTruthy();
    await expectAccessible(document.body, "tooltip shown");
  });
});
