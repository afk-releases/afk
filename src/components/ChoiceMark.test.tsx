// @vitest-environment jsdom
//
// A native radio or checkbox stretched over its label, its mark drawn beside
// it (AFK-6858): the input keeps its role and name, and its box is the label's.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { CHOICE_INPUT, CheckMark, RadioDot } from "./ChoiceMark";
import { expectAccessible } from "./test-a11y";

afterEach(() => cleanup());

describe("ChoiceMark", () => {
  it("lays each input over its whole label, named by the label's words, with its mark hidden (Q8)", async () => {
    render(
      <form>
        <label className="relative flex min-h-11 items-center gap-2">
          <input type="radio" name="kind" className={CHOICE_INPUT} defaultChecked />
          <RadioDot />
          Token
        </label>
        <label className="relative flex min-h-11 items-center gap-2">
          <input type="radio" name="kind" className={CHOICE_INPUT} />
          <RadioDot />
          Deploy key
        </label>
        <label className="relative flex min-h-11 items-center gap-2">
          <input type="checkbox" className={CHOICE_INPUT} disabled />
          <CheckMark />
          GET
        </label>
      </form>,
    );
    const token = screen.getByRole("radio", { name: "Token" }) as HTMLInputElement;
    expect(token.checked).toBe(true);
    expect(token.className).toContain("absolute inset-0 size-full");
    fireEvent.click(screen.getByRole("radio", { name: "Deploy key" }));
    expect((screen.getByRole("radio", { name: "Deploy key" }) as HTMLInputElement).checked).toBe(true);
    const get = screen.getByRole("checkbox", { name: "GET" });
    // The mark follows its input as a peer, and a screen reader hears only the input.
    expect(get.nextElementSibling?.getAttribute("aria-hidden")).toBe("true");
    expect(get.nextElementSibling?.className).toContain("peer-checked:bg-primary");
    await expectAccessible(document.body, "ChoiceMark");
  });
});
