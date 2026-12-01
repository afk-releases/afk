// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { expectAccessible } from "../test-a11y";
import { Popover, PopoverContent, PopoverDescription, PopoverHeader, PopoverTitle, PopoverTrigger } from "./popover";

afterEach(() => cleanup());

describe("Popover", () => {
  it("reads as accessible to axe, open with its header and content (Q8)", async () => {
    render(
      <Popover>
        <PopoverTrigger>Fixture details</PopoverTrigger>
        <PopoverContent>
          <PopoverHeader>
            <PopoverTitle>Acme</PopoverTitle>
            <PopoverDescription>Three products, one cell.</PopoverDescription>
          </PopoverHeader>
          <button type="button">Open Acme</button>
        </PopoverContent>
      </Popover>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Fixture details" }));
    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(screen.getByText("Three products, one cell.")).toBeTruthy();
    await expectAccessible(document.body, "popover");
  });
});
