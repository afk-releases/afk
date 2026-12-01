// @vitest-environment jsdom
//
// AFK-10867. Four or five answers an Ask's step takes are a list of radios:
// one to a row, 44pt below lg and 32px from it, one Tab stop, and the arrow
// keys move the choice.

import { useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { RadioList } from "./radio-list";
import { expectAccessible } from "../test-a11y";

afterEach(cleanup);

const OPTIONS = ["None", "Once", "2 to 5", "6 to 20", "More than 20"];

function List() {
  const [value, setValue] = useState("");
  return <RadioList label="Restarts since 10:16" options={OPTIONS} value={value} onChange={setValue} />;
}

describe("RadioList", () => {
  it("is a radio group, one choice to a row, at 44pt below lg and 32px from it", async () => {
    render(<List />);
    expect(screen.getByRole("radiogroup", { name: "Restarts since 10:16" })).toBeTruthy();
    const radios = screen.getAllByRole("radio");
    expect(radios.map((r) => r.textContent)).toEqual(OPTIONS);
    for (const r of radios) {
      expect(r.className).toContain("min-h-11");
      expect(r.className).toContain("lg:min-h-8");
      expect(r.getAttribute("aria-checked")).toBe("false");
    }
    await expectAccessible(document.body, "radio-list");
  });

  it("takes one Tab stop, and the arrow keys move the choice", async () => {
    render(<List />);
    const stops = screen.getAllByRole("radio").filter((r) => r.tabIndex === 0);
    expect(stops.map((r) => r.textContent)).toEqual(["None"]);
    const first = screen.getByRole("radio", { name: "None" });
    first.focus();
    fireEvent.keyDown(first, { key: "ArrowDown" });
    await waitFor(() => expect(screen.getByRole("radio", { name: "Once" }).getAttribute("aria-checked")).toBe("true"));
  });

  it("chooses a row on a press", async () => {
    render(<List />);
    fireEvent.click(screen.getByRole("radio", { name: "More than 20" }));
    await waitFor(() => expect(screen.getByRole("radio", { name: "More than 20" }).getAttribute("aria-checked")).toBe("true"));
  });
});
