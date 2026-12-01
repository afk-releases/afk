// @vitest-environment jsdom
//
// Q8. A row of exclusive choices is a radio group: 44pt below lg, one Tab
// stop, and the arrow keys move the choice (AFK-2442).

import { useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Segmented } from "./segmented";
import { expectAccessible } from "../test-a11y";

afterEach(cleanup);

function Row() {
  const [value, setValue] = useState<"one" | "two" | "three">("one");
  return (
    <Segmented
      label="Count"
      options={[
        ["one", "One"],
        ["two", "Two"],
        ["three", "Three"],
      ]}
      value={value}
      onChange={setValue}
    />
  );
}

describe("Segmented", () => {
  it("is a radio group whose choices meet the floor below lg (Q8)", async () => {
    render(<Row />);
    expect(screen.getByRole("radiogroup", { name: "Count" })).toBeTruthy();
    const radios = screen.getAllByRole("radio");
    expect(radios).toHaveLength(3);
    for (const r of radios) {
      expect(r.className).toContain("min-h-11");
      expect(r.className).toContain("basis-11");
      expect(r.className).toContain("lg:min-h-8");
    }
    expect(screen.getByRole("radio", { name: "One" }).getAttribute("aria-checked")).toBe("true");
    await expectAccessible(document.body, "segmented");
  });

  it("wraps between choices rather than letting a word overrun its choice (AFK-8423)", async () => {
    render(<Row />);
    const group = screen.getByRole("radiogroup", { name: "Count" });
    // A track that wraps, never equal shares that a word overruns.
    expect(group.className).toContain("flex-wrap");
    expect(group.className).not.toContain("auto-cols-fr");
    for (const r of screen.getAllByRole("radio")) {
      // Equal shares grown from one basis, 44pt below lg; no minimum width,
      // so a flex item's automatic minimum, its longest word, holds.
      expect(r.className).toMatch(/(^| )grow( |$)/);
      expect(r.className).toContain("basis-11");
      expect(r.className).toContain("lg:basis-0");
      expect(r.className).not.toMatch(/(^| )(lg:)?min-w-/);
    }
    await expectAccessible(document.body, "segmented");
  });

  it("takes one Tab stop, and the arrow keys move the choice", async () => {
    render(<Row />);
    const stops = screen.getAllByRole("radio").filter((r) => r.tabIndex === 0);
    expect(stops.map((r) => r.textContent)).toEqual(["One"]);
    const one = screen.getByRole("radio", { name: "One" });
    one.focus();
    fireEvent.keyDown(one, { key: "ArrowRight" });
    await waitFor(() => expect(screen.getByRole("radio", { name: "Two" }).getAttribute("aria-checked")).toBe("true"));
    expect(one.getAttribute("aria-checked")).toBe("false");
  });

  it("moves the choice on a click", async () => {
    render(<Row />);
    fireEvent.click(screen.getByRole("radio", { name: "Three" }));
    await waitFor(() => expect(screen.getByRole("radio", { name: "Three" }).getAttribute("aria-checked")).toBe("true"));
  });
});
