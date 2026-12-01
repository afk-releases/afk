// @vitest-environment jsdom
//
// New product's Who runs it (AFK-2647): a radio group of two cards.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import WhoRunsIt from "./WhoRunsIt";
import { expectAccessible } from "./test-a11y";

afterEach(() => cleanup());

describe("Who runs it", () => {
  it("reads as accessible to axe, and says which was picked (Q8)", async () => {
    const onChange = vi.fn();
    render(<WhoRunsIt value="afk" onChange={onChange} />);
    expect(screen.getByRole("group", { name: "Who runs it" })).toBeTruthy();
    expect((screen.getByRole("radio", { name: /^afk/ }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole("radio", { name: /^Another team/ }));
    expect(onChange).toHaveBeenCalledWith("team");
    // Each radio lies over its whole card, so its target is the card's (AFK-6858).
    const afk = screen.getByRole("radio", { name: /^afk/ });
    expect(afk.className).toContain("absolute inset-0 size-full");
    expect(afk.closest("label")!.className.split(/\s+/)).toEqual(expect.arrayContaining(["relative", "min-h-11"]));
    await expectAccessible(document.body, "WhoRunsIt");
  });
});
