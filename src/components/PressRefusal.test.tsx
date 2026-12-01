// @vitest-environment jsdom
//
// AFK-11245, Q8. A refused press's line reads as an alert in afk's words,
// accessible to axe, and draws nothing while afk has refused nothing.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import PressRefusal from "./PressRefusal";
import { expectAccessible } from "./test-a11y";

afterEach(cleanup);

describe("a refused press's line", () => {
  it("reads as an alert, wrapping within its column, and as accessible to axe (Q8)", async () => {
    render(<PressRefusal line="Couldn't change the ceiling: afk couldn't be reached." className="text-right" />);
    const line = screen.getByRole("alert");
    expect(line.textContent).toBe("Couldn't change the ceiling: afk couldn't be reached.");
    expect(line.className.split(/\s+/)).toEqual(expect.arrayContaining(["break-words", "text-destructive", "text-right"]));
    await expectAccessible(document.body, "PressRefusal");
  });

  it("draws nothing while afk has refused nothing", () => {
    const { container } = render(<PressRefusal line={null} />);
    expect(container.innerHTML).toBe("");
  });
});

describe("a refused press's line in an inline host (AFK-11246)", () => {
  it("draws as a span where asked, so a paragraph may hold it", () => {
    render(
      <p>
        Owner <PressRefusal as="span" line="Couldn't change the owner: afk couldn't be reached." />
      </p>,
    );
    const line = screen.getByRole("alert");
    expect({ tag: line.tagName, text: line.textContent }).toEqual({ tag: "SPAN", text: "Couldn't change the owner: afk couldn't be reached." });
  });
});
